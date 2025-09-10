import { receiveIngest, deleteMessage } from '../services/sqsService';
import { s3Client } from '../services/s3Service';
import { HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import { extractText } from '../services/textExtractors';
import { simpleChunk } from '../services/chunkService';
import aiService from '../services/aiService';
import { ensureIndices, indexChunk } from '../services/searchService';
import { v4 as uuidv4 } from 'uuid';
import pLimit from 'p-limit';

const BUCKET = process.env.AWS_S3_BUCKET as string;

// Optimal concurrency based on system resources
const MAX_CONCURRENT_PROCESSING = parseInt(process.env.MAX_CONCURRENT_PROCESSING || '5');
const MAX_SQS_MESSAGES = parseInt(process.env.MAX_SQS_MESSAGES || '10');

// Create concurrency limiter
const limit = pLimit(MAX_CONCURRENT_PROCESSING);

async function streamToBuffer(stream: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on('data', (d: Buffer) => chunks.push(d));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

export class IngestionWorker {
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private processingStats = {
    totalProcessed: 0,
    totalFailed: 0,
    totalChunks: 0,
    startTime: Date.now()
  };

  async start() {
    if (this.running) return;
    await ensureIndices().catch((e) => console.warn('ensureIndices error', e.message));
    this.running = true;
    console.log(`🧵 IngestionWorker started with ${MAX_CONCURRENT_PROCESSING} concurrent processors`);
    this.loopPromise = this.loop();
  }

  stop() {
    this.running = false;
  }

  private async loop() {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let pollCount = 0;
    
    console.log('🔄 Starting SQS ingestion worker loop...');
    
    while (this.running) {
      try {
        pollCount++;
        console.log(`🔄 Poll attempt #${pollCount} - ${new Date().toISOString()}`);
        
        // Fetch more messages for parallel processing
        const messages = await receiveIngest(MAX_SQS_MESSAGES, 20);
        if (!messages || messages.length === 0) {
          console.log('⏳ No messages available, waiting 1s before next poll...');
          await sleep(1000);
          continue;
        }

        console.log(`📦 Processing ${messages.length} message(s) in parallel...`);
        
        // Process messages in parallel with controlled concurrency
        const processingPromises = messages.map(message => 
          limit(() => this.processMessage(message))
        );
        
        // Wait for all processing to complete
        const results = await Promise.allSettled(processingPromises);
        
        // Log results
        const successful = results.filter(r => r.status === 'fulfilled').length;
        const failed = results.filter(r => r.status === 'rejected').length;
        
        console.log(`✅ Batch completed: ${successful} successful, ${failed} failed`);
        
        // Update stats
        this.processingStats.totalProcessed += successful;
        this.processingStats.totalFailed += failed;
        
        // Log stats every 10 batches
        if (pollCount % 10 === 0) {
          this.logStats();
        }
        
      } catch (error) {
        console.error('❌ Transient error in worker loop:', error);
        await sleep(1000);
      }
    }
    
    console.log('🛑 SQS ingestion worker loop stopped');
  }

  private async processMessage(message: any): Promise<void> {
    const receipt = message.ReceiptHandle as string;
    const startTime = Date.now();
    
    try {
      const body = JSON.parse(message.Body || '{}');
      console.log('📋 Processing message:', {
        messageId: message.MessageId,
        type: body.type,
        bucket: body.bucket,
        key: body.key,
        itemId: body.itemId
      });
      
      if (body.type !== 'INGEST_OBJECT') {
        console.log('⚠️ Skipping non-ingest message:', body.type);
        await deleteMessage(receipt);
        return;
      }
      
      console.log('🔄 Starting object processing...');
      await this.processObject(body);
      
      const processingTime = Date.now() - startTime;
      console.log(`✅ Object processed successfully in ${processingTime}ms`);
      
      await deleteMessage(receipt);
      console.log('🗑️ Message deleted from queue');
      
    } catch (err: any) {
      const processingTime = Date.now() - startTime;
      console.error('❌ IngestionWorker error processing message:', {
        messageId: message.MessageId,
        error: err?.message,
        processingTime: `${processingTime}ms`,
        stack: err?.stack
      });
      // Don't delete message to allow retry
      throw err;
    }
  }

  private async processObject(body: any): Promise<void> {
    const { bucket, key, itemId, contentType } = body as { bucket: string; key: string; itemId?: string; contentType?: string };
    
    console.log('📄 Processing document:', {
      bucket: bucket || BUCKET,
      key,
      itemId,
      contentType
    });
    
    // Ensure object exists
    try {
      console.log('🔍 Checking if S3 object exists...');
      await s3Client.send(new HeadObjectCommand({ Bucket: bucket || BUCKET, Key: key }));
      console.log('✅ S3 object exists');
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 404) {
        console.log('❌ S3 object not found, skipping...');
        throw new Error('Object not yet uploaded');
      }
      throw e;
    }

    // Download
    console.log('⬇️ Downloading object from S3...');
    const getRes = await s3Client.send(new GetObjectCommand({ Bucket: bucket || BUCKET, Key: key }));
    const bodyStream: any = (getRes as any).Body;
    const buf = await streamToBuffer(bodyStream);
    console.log(`📦 Downloaded ${buf.length} bytes`);

    // Extract text
    console.log('📝 Extracting text from document...');
    const extract = await extractText(buf, contentType || (getRes.ContentType || 'application/octet-stream'), key.split('/').pop());
    
    if (!extract.text || extract.text.trim().length === 0) {
      console.log('⚠️ No text extracted from document');
      if (itemId) {
        const repo = AppDataSource.getRepository(UploadItem);
        const item = await repo.findOne({ where: { id: itemId } });
        if (item) {
          item.errorMessage = 'No text extracted';
          await repo.save(item);
        }
      }
      return;
    }
    
    console.log(`📄 Extracted ${extract.text.length} characters of text`);

    // Chunk
    console.log('✂️ Chunking text...');
    const chunks = simpleChunk(extract.text, { chunkSize: 2000, overlap: 200 });
    if (chunks.length === 0) {
      console.log('⚠️ No chunks created');
      return;
    }
    console.log(`📦 Created ${chunks.length} chunks`);

    // Embeddings (batch)
    console.log('🧠 Generating embeddings...');
    const embedRes = await aiService.embed(chunks);
    const vectors = Array.isArray(embedRes) ? embedRes.map(e => e.vector) : [embedRes.vector];
    console.log(`🔢 Generated ${vectors.length} embeddings`);

    // Index in parallel
    console.log('💾 Indexing chunks in OpenSearch...');
    const modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
    const now = new Date().toISOString();
    
    // Index chunks in parallel for better performance
    const indexingPromises = chunks.map(async (chunk, i) => {
      const chunk_id = uuidv4();
      await indexChunk({
        chunk_id,
        doc_id: itemId || key,
        text: chunk,
        knn_vector: vectors[i],
        model_version: String(modelVersion || ''),
        created_at: now,
      });
      console.log(`📝 Indexed chunk ${i + 1}/${chunks.length}`);
    });
    
    await Promise.all(indexingPromises);
    console.log('✅ All chunks indexed successfully');
    
    // Update stats
    this.processingStats.totalChunks += chunks.length;

    // Mark item success (optional)
    if (itemId) {
      console.log('📊 Updating upload item status...');
      const repo = AppDataSource.getRepository(UploadItem);
      const item = await repo.findOne({ where: { id: itemId } });
      if (item) {
        item.errorMessage = null;
        await repo.save(item);
        console.log('✅ Upload item marked as processed');
      }
    }
    
    console.log('🎉 Document processing completed successfully');
  }

  private logStats() {
    const uptime = Date.now() - this.processingStats.startTime;
    const uptimeMinutes = Math.round(uptime / 60000);
    const docsPerMinute = this.processingStats.totalProcessed / uptimeMinutes;
    
    console.log('📊 Processing Statistics:', {
      totalProcessed: this.processingStats.totalProcessed,
      totalFailed: this.processingStats.totalFailed,
      totalChunks: this.processingStats.totalChunks,
      uptimeMinutes,
      docsPerMinute: Math.round(docsPerMinute * 100) / 100,
      successRate: Math.round((this.processingStats.totalProcessed / (this.processingStats.totalProcessed + this.processingStats.totalFailed)) * 100)
    });
  }
}

export const ingestionWorker = new IngestionWorker();