import { receiveIngest, deleteMessage } from '../services/sqsService';
import { s3Client, getS3ObjectSize } from '../services/s3Service';
import { HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import { DocumentProcessingJob, ProcessingStatus } from '../Database/models/DocumentProcessingJob';
import { isCorruptedPdfError, getCorruptedPdfMessage } from '../utils/pdfErrorHandler';
import { extractText } from '../services/textExtractors';
import { simpleChunk, chunkWithLegalStructure } from '../services/chunkService';
import aiService from '../services/aiService';
import { ensureIndices, indexChunk, indexPage, indexDocument, PAGES_INDEX } from '../services/searchService';
import { generateS3Url } from '../services/s3Service';
import { v4 as uuidv4 } from 'uuid';
import pLimit from 'p-limit';
import { optimizeMemory } from '../utils/memoryUtils';
import { extractEntitiesFromText } from '../services/entityExtractionService';
import { ocrJobTracker } from '../services/ocrJobTracker';
import { startPollingService, stopPollingService } from '../services/ocrPollingService';
import { enqueueIngest } from '../services/sqsService';
import { processLargePdfWithOCR } from '../services/largeFileProcessor';
import { splitDocumentIntoPageChunks } from '../services/documentSplitterService';
import { processPageChunk } from '../services/pageChunkProcessor';
import logger from '../utils/logger';
import { getS3DownloadUrl } from '../services/s3Service';
import { processPdfWithManyPages } from '../services/pageBasedProcessor';
import { jobStatusService, JobStage } from '../services/jobStatusService';
import { getConfigForRole } from '../utils/roleBasedConfig';

// Removed hardcoded BUCKET constant - will use role-based selection instead


// Optimal concurrency based on system resources
// Reduced from 5 to 2 to prevent memory issues with large files
const MAX_CONCURRENT_PROCESSING = parseInt(process.env.MAX_CONCURRENT_PROCESSING || '2');
const MAX_SQS_MESSAGES = parseInt(process.env.MAX_SQS_MESSAGES || '5');
const OCR_MAX_CONCURRENT_JOBS = parseInt(process.env.OCR_MAX_CONCURRENT_JOBS || '7');
const OCR_MAX_DISK_USAGE_MB = parseInt(process.env.OCR_MAX_DISK_USAGE_MB || '300');

// Polling optimization settings
const MAX_CONSECUTIVE_EMPTY_POLLS = parseInt(process.env.MAX_CONSECUTIVE_EMPTY_POLLS || '10');
const MAX_BACKOFF_WAIT_MS = parseInt(process.env.MAX_BACKOFF_WAIT_MS || '30000'); // 30 seconds
const RESET_POLL_COUNT = parseInt(process.env.RESET_POLL_COUNT || '10000');

// Create concurrency limiter
const limit = pLimit(MAX_CONCURRENT_PROCESSING);

// Memory-efficient streaming text extraction
// For files > 10MB, this will still load into memory but we check size before calling this
async function streamToText(stream: any, contentType: string, fileName?: string): Promise<any> {
  return new Promise(async (resolve, reject) => {
    try {
      const fileNameLower = (fileName || '').toLowerCase();
      const contentTypeLower = (contentType || '').toLowerCase();

      // Files that need binary buffer processing (not plain text)
      const needsBinaryProcessing =
        contentTypeLower === 'application/pdf' || fileNameLower.endsWith('.pdf') ||
        contentTypeLower === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
        contentTypeLower === 'application/vnd.ms-excel' ||
        fileNameLower.endsWith('.xlsx') || fileNameLower.endsWith('.xls') ||
        contentTypeLower === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        fileNameLower.endsWith('.docx') ||
        contentTypeLower.startsWith('image/');

      if (needsBinaryProcessing) {
        // Convert stream to buffer for binary file processing
        // NOTE: This loads entire file into memory - size check should be done BEFORE calling this
        const chunks: Buffer[] = [];
        let totalSize = 0;
        const MAX_MEMORY_SIZE = 15 * 1024 * 1024; // 15MB limit for in-memory processing

        stream.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          totalSize += chunk.length;

          // Safety check: if we exceed 15MB during streaming, abort
          if (totalSize > MAX_MEMORY_SIZE) {
            stream.destroy();
            reject(new Error(`File size (${Math.round(totalSize / 1024 / 1024)}MB) exceeds 15MB in-memory limit`));
          }
        });

        stream.on('error', reject);
        stream.on('end', async () => {
          try {
            const buffer = Buffer.concat(chunks);
            logger.info(`Loaded ${Math.round(buffer.length / 1024 / 1024)}MB into memory for processing`);

            // Memory check before processing
            const memUsage = process.memoryUsage();
            const rssMB = Math.round(memUsage.rss / 1024 / 1024);
            if (rssMB > 700) {
              reject(new Error(`Memory too high (${rssMB}MB) before text extraction - aborting to prevent OOM`));
              return;
            }

            const result = await extractText(buffer, contentType, fileName);

            // Clear buffer reference to help GC
            chunks.length = 0;

            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      } else {
        // For plain text files (TXT, CSV, etc.), read as text directly
        let text = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => text += chunk);
        stream.on('error', reject);
        stream.on('end', () => resolve({ text }));
      }
    } catch (error) {
      reject(error);
    }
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
    // Note: Indices should be created during deployment, not at worker startup
    this.running = true;
    logger.info(`Worker started (${MAX_CONCURRENT_PROCESSING} concurrent)`);

    // Start OCR polling service
    startPollingService();

    this.loopPromise = this.loop();
  }

  stop() {
    this.running = false;
    // Stop OCR polling service
    stopPollingService();
  }

  getHealthStatus() {
    const uptime = Date.now() - this.processingStats.startTime;
    return {
      running: this.running,
      uptimeMs: uptime,
      uptimeMinutes: Math.round(uptime / 60000),
      totalProcessed: this.processingStats.totalProcessed,
      totalFailed: this.processingStats.totalFailed,
      totalChunks: this.processingStats.totalChunks,
      successRate: this.processingStats.totalProcessed + this.processingStats.totalFailed > 0
        ? Math.round((this.processingStats.totalProcessed / (this.processingStats.totalProcessed + this.processingStats.totalFailed)) * 100)
        : 0,
      docsPerMinute: Math.round((this.processingStats.totalProcessed / Math.max(1, uptime / 60000)) * 100) / 100
    };
  }

  private async loop() {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let pollCount = 0;
    let consecutiveEmptyPolls = 0;

    // console.log('🔄 Starting SQS ingestion worker loop...');

    while (this.running) {
      try {
        pollCount++;

        // Reset poll count periodically to prevent memory issues
        if (pollCount >= RESET_POLL_COUNT) {
          pollCount = 1;
          // console.log('🔄 Poll count reset to prevent memory accumulation');
        }

        // Only log every 100 polls or when processing messages
        const shouldLogPoll = pollCount % 100 === 0;
        // if (shouldLogPoll) {
        //   console.log(`🔄 Poll attempt #${pollCount} - ${new Date().toISOString()}`);
        // }

        // Memory check before fetching messages
        const memUsage = process.memoryUsage();
        const rssMB = Math.round(memUsage.rss / 1024 / 1024);

        if (rssMB > 700) {
          logger.warn(`Memory too high (${rssMB}MB), skipping message fetch to prevent OOM`);
          await sleep(5000); // Wait 5 seconds before checking again
          continue;
        }

        // Check OCR job limits before fetching messages
        const activeJobCount = ocrJobTracker.getJobCount();
        const totalDiskUsage = ocrJobTracker.getTotalDiskUsage();
        const totalDiskUsageMB = Math.round(totalDiskUsage / 1024 / 1024);

        if (activeJobCount >= OCR_MAX_CONCURRENT_JOBS) {
          logger.info(`Max concurrent OCR jobs (${activeJobCount}/${OCR_MAX_CONCURRENT_JOBS}) reached, skipping SQS poll`);
          await sleep(5000); // Wait 5 seconds before checking again
          continue;
        }

        if (totalDiskUsageMB >= OCR_MAX_DISK_USAGE_MB) {
          logger.info(`Max disk usage (${totalDiskUsageMB}MB/${OCR_MAX_DISK_USAGE_MB}MB) reached, skipping SQS poll`);
          await sleep(5000); // Wait 5 seconds before checking again
          continue;
        }

        // Fetch more messages for parallel processing
        const messages = await receiveIngest(MAX_SQS_MESSAGES, 20);

        if (!messages || messages.length === 0) {
          consecutiveEmptyPolls++;

          // Implement exponential backoff for empty polls
          let waitTime = 1000; // Base 1 second
          if (consecutiveEmptyPolls > MAX_CONSECUTIVE_EMPTY_POLLS) {
            // Cap at configured max wait time
            waitTime = Math.min(MAX_BACKOFF_WAIT_MS, 1000 * Math.pow(1.5, consecutiveEmptyPolls - MAX_CONSECUTIVE_EMPTY_POLLS));
          }

          // if (shouldLogPoll || consecutiveEmptyPolls % 10 === 0) {
          //   console.log(`⏳ No messages available (${consecutiveEmptyPolls} consecutive empty polls), waiting ${waitTime}ms...`);
          // }

          await sleep(waitTime);
          continue;
        }

        // Reset consecutive empty polls counter when we get messages
        consecutiveEmptyPolls = 0;

        logger.info(`Processing ${messages.length} messages`);

        // Process messages in parallel with controlled concurrency
        const processingPromises = messages.map(message =>
          limit(() => this.processMessage(message))
        );

        // Wait for all processing to complete
        const results = await Promise.allSettled(processingPromises);

        // Log results
        const successful = results.filter(r => r.status === 'fulfilled').length;
        const failed = results.filter(r => r.status === 'rejected').length;

        logger.info(`Batch: ${successful} success, ${failed} failed`);

        // Update stats
        this.processingStats.totalProcessed += successful;
        this.processingStats.totalFailed += failed;

        // Log stats every 50 successful batches to reduce log noise
        if (pollCount % 50 === 0 && successful > 0) {
          this.logStats();
        }

      } catch (error: any) {
        const errorMsg = error?.message || String(error);
        const errorStack = error?.stack || '';
        logger.error('Transient error in worker loop:', errorMsg);
        if (errorStack) {
          logger.error('Stack:', errorStack);
        }
        // Check for the specific "getBytes" error from pdf-parse
        if (errorMsg.includes('getBytes') || errorMsg.includes('Cannot read properties of null')) {
          logger.warn('This appears to be a pdf-parse error - the document may be corrupted');
        }
        await sleep(1000);
      }
    }

    logger.info('SQS ingestion worker loop stopped');
  }

  private async processMessage(message: any): Promise<void> {
    const receipt = message.ReceiptHandle as string;
    const startTime = Date.now();

    try {
      const body = JSON.parse(message.Body || '{}');
      logger.debug('Processing message:', {
        messageId: message.MessageId,
        bodyType: typeof body,
        hasRecords: Array.isArray(body.Records),
        recordsCount: Array.isArray(body.Records) ? body.Records.length : 0
      });

      // Handle S3 event notifications (SNS messages)
      if (body.Records && Array.isArray(body.Records)) {
        logger.info('Processing S3 event notification...');
        await this.processS3Event(body);
      }
      // Handle custom INGEST_OBJECT messages
      else if (body.type === 'INGEST_OBJECT') {
        logger.info('Processing custom ingest message...');
        await this.processObject(body);
      }
      // Handle large PDF processing
      else if (body.type === 'PROCESS_LARGE_PDF') {
        logger.info('Processing large PDF message...');
        await this.processLargePdf(body);
      }
      // Handle many pages PDF processing
      else if (body.type === 'PROCESS_MANY_PAGES_PDF') {
        logger.info('Processing many pages PDF message...');
        await this.processManyPagesPdf(body);
      }
      // Handle image processing
      else if (body.type === 'PROCESS_IMAGE') {
        logger.info('Processing image message...');
        await this.processImage(body);
      }
      // Handle document splitting (PDFs only)
      else if (body.type === 'SPLIT_DOCUMENT') {
        // Validate this is a PDF before attempting to split
        const contentType = body.contentType || '';
        const key = body.key || '';
        const isPdf = contentType === 'application/pdf' || key.toLowerCase().endsWith('.pdf');

        if (!isPdf) {
          logger.warn(`SPLIT_DOCUMENT message received for non-PDF file: ${key} (${contentType}). Redirecting to INGEST_OBJECT.`);
          // Redirect to standard processing instead
          body.type = 'INGEST_OBJECT';
          await this.processObject(body);
        } else {
          logger.info('Processing document split message...');
          await this.splitDocument(body);
        }
      }
      // Handle page chunk processing
      else if (body.type === 'PROCESS_PAGE_CHUNK') {
        logger.info('Processing page chunk message...');
        await this.processPageChunk(body);
      }
      else {
        logger.warn('Skipping unknown message type:', body.type || 'unknown');
        // TEMPORARILY DISABLED: Delete unknown message types to prevent queue buildup
        // await deleteMessage(receipt);
        logger.warn('TEMPORARILY SKIPPING: Unknown message type deletion');
        return;
      }

      const processingTime = Date.now() - startTime;
      logger.info(`Message processed successfully in ${processingTime}ms`);

      // Delete message after successful processing
      await deleteMessage(receipt);
      logger.info('SQS message deleted after successful processing');

    } catch (err: any) {
      const processingTime = Date.now() - startTime;
      logger.error('IngestionWorker error processing message:', {
        messageId: message.MessageId,
        error: err?.message,
        processingTime: `${processingTime}ms`,
        stack: err?.stack
      });
      // Don't delete message to allow retry
      throw err;
    }
  }

  private async processS3Event(s3Event: any): Promise<void> {
    logger.info(`Processing S3 event with ${s3Event.Records.length} record(s)`);

    for (const record of s3Event.Records) {
      try {
        if (record.eventSource === 'aws:s3' && record.eventName?.startsWith('ObjectCreated')) {
          const bucket = record.s3.bucket.name;
          const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '));
          const contentType = record.s3.object.contentType || 'application/octet-stream';

          logger.info('Processing S3 object:', { bucket, key, contentType });

          // Detect if this is an image file and route accordingly
          // Check both content type and file extension for robust detection
          const isImageFile = contentType.startsWith('image/') ||
            key.toLowerCase().match(/\.(tif|tiff|jpg|jpeg|png)$/);

          logger.debug(`File detection: contentType="${contentType}", isImageFile=${isImageFile}`);

          if (isImageFile) {
            logger.info('Detected image file, routing to image processing');
            await this.processImage({
              bucket,
              key,
              contentType,
              imageType: contentType
            });
          } else {
            logger.info('Regular document, using standard processing');
            // Process the S3 object
            await this.processObject({
              bucket,
              key,
              contentType
            });
          }
        } else {
          logger.warn('Skipping non-ObjectCreated event:', record.eventName);
        }
      } catch (err: any) {
        logger.error('Error processing S3 record:', {
          eventName: record.eventName,
          bucket: record.s3?.bucket?.name,
          key: record.s3?.object?.key,
          error: err?.message
        });
        // Continue processing other records
      }
    }
  }

  private async processLargePdf(body: any): Promise<void> {
    const { bucket, key, itemId, tenantId, createdByUserId, userAccessList, pagesPerChunk, ocrJobs, retryCount = 0, maxRetries = 3, userRole } = body;

    // Get role-based configuration
    const config = getConfigForRole(userRole);
    const targetBucket = bucket || config.bucket;

    console.log('🚀 Starting large PDF processing:', {
      bucket: targetBucket,
      key,
      itemId,
      userRole: userRole || 'default (admin)',
      pagesPerChunk,
      ocrJobs,
      retryCount,
      maxRetries
    });

    try {

      const result = await processLargePdfWithOCR({
        bucket: targetBucket,
        key,
        itemId,
        tenantId,
        userId: createdByUserId,
        userAccessList,
        pagesPerChunk: pagesPerChunk || 20,
        ocrJobs: ocrJobs || '1'
      });

      if (result.success) {
        console.log(`✅ Large PDF processed successfully: ${result.totalChunks} chunks indexed`);
        this.processingStats.totalChunks += result.totalChunks;

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = null;
            await repo.save(item);
          }
        }
      } else {
        throw new Error(result.error || 'Large PDF processing failed');
      }

    } catch (error: any) {
      console.error('❌ Large PDF processing error:', error);

      // Check if we should retry
      if (retryCount < maxRetries) {
        const newRetryCount = retryCount + 1;
        console.log(`🔄 Retrying large PDF processing (attempt ${newRetryCount}/${maxRetries}):`, {
          key,
          error: error.message
        });

        // Re-queue the message with incremented retry count
        await enqueueIngest({
          type: 'PROCESS_LARGE_PDF',
          bucket: targetBucket,
          key,
          itemId,
          tenantId,
          createdByUserId,
          userAccessList,
          userRole,
          pagesPerChunk,
          ocrJobs,
          retryCount: newRetryCount,
          maxRetries
        });

        console.log(`✅ Message re-queued for retry ${newRetryCount}/${maxRetries}`);
        return; // Don't throw error, message will be retried
      } else {
        // Max retries exceeded, mark as failed
        console.error(`❌ Max retries (${maxRetries}) exceeded for file: ${key}`);

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = `Large PDF processing failed after ${maxRetries} attempts: ${error.message}`;
            await repo.save(item);
          }
        }

        // Don't throw error to avoid infinite retries
        console.log(`🗑️ File ${key} removed from processing after ${maxRetries} failed attempts`);
        return;
      }
    }
  }

  private async processManyPagesPdf(body: any): Promise<void> {
    const { bucket, key, itemId, tenantId, createdByUserId, userAccessList, pagesPerChunk, ocrJobs, retryCount = 0, maxRetries = 3, userRole } = body;

    // Get role-based configuration
    const config = getConfigForRole(userRole);
    const targetBucket = bucket || config.bucket;

    console.log('🚀 Starting many pages PDF processing:', {
      bucket: targetBucket,
      key,
      itemId,
      userRole: userRole || 'default (admin)',
      pagesPerChunk,
      ocrJobs,
      retryCount,
      maxRetries
    });

    try {

      const result = await processPdfWithManyPages({
        bucket: targetBucket,
        key,
        itemId,
        tenantId,
        userId: createdByUserId,
        userAccessList,
        pagesPerChunk: pagesPerChunk || 20,
        ocrJobs: ocrJobs || '1'
      });

      if (result.success) {
        console.log(`✅ Many pages PDF processed successfully: ${result.totalChunks} chunks indexed`);
        this.processingStats.totalChunks += result.totalChunks;

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = null;
            await repo.save(item);
          }
        }
      } else {
        throw new Error(result.error || 'Many pages PDF processing failed');
      }

    } catch (error: any) {
      console.error('❌ Many pages PDF processing error:', error);

      // Check if we should retry
      if (retryCount < maxRetries) {
        const newRetryCount = retryCount + 1;
        console.log(`🔄 Retrying many pages PDF processing (attempt ${newRetryCount}/${maxRetries}):`, {
          key,
          error: error.message
        });

        // Re-queue the message with incremented retry count
        await enqueueIngest({
          type: 'PROCESS_MANY_PAGES_PDF',
          bucket: targetBucket,
          key,
          itemId,
          tenantId,
          createdByUserId,
          userAccessList,
          userRole,
          pagesPerChunk,
          ocrJobs,
          retryCount: newRetryCount,
          maxRetries
        });

        console.log(`✅ Message re-queued for retry ${newRetryCount}/${maxRetries}`);
        return; // Don't throw error, message will be retried
      } else {
        // Max retries exceeded, mark as failed
        console.error(`❌ Max retries (${maxRetries}) exceeded for file: ${key}`);

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = `Many pages PDF processing failed after ${maxRetries} attempts: ${error.message}`;
            await repo.save(item);
          }
        }

        // Don't throw error to avoid infinite retries
        console.log(`🗑️ File ${key} removed from processing after ${maxRetries} failed attempts`);
        return;
      }
    }
  }

  private async processImage(body: any): Promise<void> {
    const { bucket, key, itemId, tenantId, createdByUserId, userAccessList, imageType, retryCount = 0, maxRetries = 3, userRole } = body;

    // Get role-based configuration
    const config = getConfigForRole(userRole);
    const targetBucket = bucket || config.bucket;

    console.log('🖼️ Processing image:', {
      key,
      userRole: userRole || 'default (admin)',
      bucket: targetBucket
    });

    try {
      // Download image from S3
      console.log('⬇️ Downloading image from S3...');
      const getRes = await s3Client.send(new GetObjectCommand({ Bucket: targetBucket, Key: key }));
      const bodyStream: any = (getRes as any).Body;

      // Convert stream to buffer
      const chunks: Buffer[] = [];
      for await (const chunk of bodyStream) {
        chunks.push(chunk);
      }
      const imageBuffer = Buffer.concat(chunks);

      console.log(`📦 Downloaded image: ${Math.round(imageBuffer.length / 1024 / 1024)}MB`);

      // Extract text using OCR API (no conversion needed)
      const contentType = getRes.ContentType || 'image/jpeg';
      const fileName = key.split('/').pop();

      console.log('📝 Extracting text from image using OCR API...');
      const extractResult = await extractText(imageBuffer, contentType, fileName);

      if (!extractResult.text || extractResult.text.trim().length === 0) {
        console.log('⚠️ No text extracted from image');
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = 'No text extracted from image';
            await repo.save(item);
          }
        }
        return;
      }

      console.log(`📄 Extracted ${extractResult.text.length} characters of text from image`);

      // Chunk with legal structure awareness
      console.log('✂️ Chunking text with legal structure analysis...');
      const chunksWithMetadata = chunkWithLegalStructure(extractResult.text, { chunkSize: 2000, overlap: 200 });
      if (chunksWithMetadata.length === 0) {
        console.log('⚠️ No chunks created from image text');
        return;
      }
      console.log(`📦 Created ${chunksWithMetadata.length} chunks from image text`);

      // Extract entities from full text
      console.log('🔍 Extracting entities from image text...');
      const entities = await extractEntitiesFromText(extractResult.text);
      console.log('✅ Extracted entities from image');

      // Generate embeddings
      console.log('🧠 Generating embeddings for image chunks...');
      const chunkTexts = chunksWithMetadata.map(c => c.text);
      const vectors: number[][] = [];
      let modelVersion: string | undefined;

      for (let i = 0; i < chunkTexts.length; i++) {
        const embedRes = await aiService.embed([chunkTexts[i]]);
        const vector = Array.isArray(embedRes) ? embedRes[0].vector : embedRes.vector;
        vectors.push(vector);
        if (!modelVersion) {
          modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
        }
      }
      console.log(`✅ Generated ${vectors.length} embeddings`);

      // Generate S3 URL
      const s3Url = await getS3DownloadUrl(key, 86400, undefined, targetBucket); // 24 hour expiry

      // Index chunks
      console.log('📇 Indexing image chunks to OpenSearch...');
      let chunksIndexed = 0;
      for (let i = 0; i < chunksWithMetadata.length; i++) {
        const chunk = chunksWithMetadata[i];
        const chunkId = uuidv4();
        const now = new Date().toISOString();

        await indexChunk({
          chunk_id: chunkId,
          doc_id: uuidv4(),
          tenant_id: tenantId || 'default',
          original_file_name: fileName || key,
          s3_url: s3Url,
          s3_key: key,
          text: chunk.text,
          page_start: 0,
          page_end: 0,
          page_number: 1,
          section_title: chunk.sectionTitle || '',
          clause_number: chunk.clauseNumber || '',
          source_context: chunk.sourceContext || '',
          start_index: 0,
          end_index: chunk.text.length,
          embedding: vectors[i],
          model_version: modelVersion || 'text-embedding-3-small',
          created_at: now,
          user_access_list: userAccessList,
          relationships: entities.relationships,
          citations: entities.citations,
          sequence_number: 1000, // Default for single image
        });
        chunksIndexed++;
      }

      console.log(`✅ Image processed successfully: ${chunksIndexed} chunks indexed`);
      this.processingStats.totalChunks += chunksIndexed;

      // Update item status if itemId is provided
      if (itemId) {
        const repo = AppDataSource.getRepository(UploadItem);
        const item = await repo.findOne({ where: { id: itemId } });
        if (item) {
          item.errorMessage = null;
          await repo.save(item);
        }
      }

    } catch (error: any) {
      console.error('❌ Image processing error:', error);

      // Check if we should retry
      if (retryCount < maxRetries) {
        const newRetryCount = retryCount + 1;
        console.log(`🔄 Retrying image processing (attempt ${newRetryCount}/${maxRetries}):`, {
          key,
          error: error.message
        });

        // Re-queue the message with incremented retry count
        await enqueueIngest({
          type: 'PROCESS_IMAGE',
          bucket,
          key,
          itemId,
          tenantId,
          createdByUserId,
          userAccessList,
          imageType,
          retryCount: newRetryCount,
          maxRetries
        });

        console.log(`✅ Message re-queued for retry ${newRetryCount}/${maxRetries}`);
        return; // Don't throw error, message will be retried
      } else {
        // Max retries exceeded, mark as failed
        console.error(`❌ Max retries (${maxRetries}) exceeded for image: ${key}`);

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = `Image processing failed after ${maxRetries} attempts: ${error.message}`;
            await repo.save(item);
          }
        }

        // Don't throw error to avoid infinite retries
        console.log(`🗑️ Image ${key} removed from processing after ${maxRetries} failed attempts`);
        return;
      }
    }
  }

  private async processObject(body: any): Promise<void> {
    const { bucket, key, itemId, contentType, tenantId, userAccessList, retryCount = 0, maxRetries = 3, jobId, userRole } = body as {
      bucket: string;
      key: string;
      itemId?: string;
      contentType?: string;
      tenantId?: string;
      userAccessList?: string[];
      retryCount?: number;
      maxRetries?: number;
      jobId?: string;
      userRole?: string;
    };

    // Get role-based configuration
    const config = getConfigForRole(userRole);
    const targetBucket = bucket || config.bucket;
    const targetIndex = config.chunksIndex;

    console.log('🔐 Role-based configuration:', {
      userRole: userRole || 'default (admin)',
      bucket: targetBucket,
      chunksIndex: targetIndex
    });


    try {
      // Memory check before processing - lowered threshold to 600MB (60% of 1GB)
      const memUsage = process.memoryUsage();
      const rssMB = Math.round(memUsage.rss / 1024 / 1024);

      if (rssMB > 600) { // 60% of 1GB dyno limit - more conservative
        console.warn(`⚠️ Memory too high (${rssMB}MB), deferring processing to prevent OOM`);

        // Update item status if itemId is provided
        if (itemId) {
          try {
            const repo = AppDataSource.getRepository(UploadItem);
            const item = await repo.findOne({ where: { id: itemId } });
            if (item) {
              item.errorMessage = `Memory threshold exceeded (${rssMB}MB) - processing deferred`;
              await repo.save(item);
            }
          } catch (dbError: any) {
            console.error('❌ Error updating item status:', dbError.message);
          }
        }

        // Don't throw - return gracefully to allow worker to continue
        return;
      }

      console.log(`📊 Starting processing with ${rssMB}MB memory used`);
      console.log('📄 Processing document:', {
        bucket: targetBucket,
        key,
        itemId,
        contentType
      });

      // Check file size BEFORE downloading to prevent OOM
      let fileSizeBytes: number | null = null;
      try {
        const headRes = await s3Client.send(new HeadObjectCommand({ Bucket: targetBucket, Key: key }));
        fileSizeBytes = headRes.ContentLength || null;

        if (fileSizeBytes !== null) {
          const fileSizeMB = Math.round(fileSizeBytes / 1024 / 1024);
          console.log(`📊 File size: ${fileSizeMB}MB`);

          // For files > 20MB, route to large file processing to prevent OOM
          if (fileSizeMB > 20) {
            console.warn(`⚠️ File exceeds 20MB (${fileSizeMB}MB), routing to large file processing to prevent OOM`);

            // Update item status if itemId is provided
            if (itemId) {
              try {
                const repo = AppDataSource.getRepository(UploadItem);
                const item = await repo.findOne({ where: { id: itemId } });
                if (item) {
                  item.errorMessage = `File size (${fileSizeMB}MB) exceeds 20MB limit for standard processing - use large file processing`;
                  await repo.save(item);
                }
              } catch (dbError: any) {
                console.error('❌ Error updating item status:', dbError.message);
              }
            }

            // Re-queue as large PDF processing if it's a PDF
            const detectedContentType = contentType || '';
            const isPdf = detectedContentType === 'application/pdf' || key.toLowerCase().endsWith('.pdf');

            if (isPdf) {
              await enqueueIngest({
                type: 'PROCESS_LARGE_PDF',
                bucket: targetBucket,
                key,
                itemId,
                userRole,
                pagesPerChunk: 20,
                ocrJobs: '1'
              });
              console.log('✅ Re-queued as large PDF processing');
            } else {
              console.warn('⚠️ Large non-PDF file - cannot process with current setup');
            }

            return;
          }
        }
      } catch (e: any) {
        if (e?.$metadata?.httpStatusCode === 404) {
          console.log('❌ S3 object not found, skipping and marking as processed...');
          // Update item status if itemId is provided
          if (itemId) {
            const repo = AppDataSource.getRepository(UploadItem);
            const item = await repo.findOne({ where: { id: itemId } });
            if (item) {
              item.errorMessage = 'S3 object not found';
              await repo.save(item);
              console.log('✅ Upload item marked as failed (object not found)');
            }
          }
          // Return without throwing error to allow SQS message deletion
          return;
        }
        throw e;
      }

      // Download and extract text in streaming fashion
      console.log('⬇️ Downloading object from S3...');

      // Update job status to OCR processing if jobId is provided
      if (jobId) {
        await jobStatusService.updateJobStatus(jobId, JobStage.OCR_PROCESSING).catch(err => {
          console.warn(`⚠️ Failed to update job status for ${jobId}:`, err.message);
        });
      }

      const getRes = await s3Client.send(new GetObjectCommand({ Bucket: targetBucket, Key: key }));
      const bodyStream: any = (getRes as any).Body;

      // Extract text using streaming approach
      console.log('📝 Extracting text from document...');
      const extract: any = await streamToText(bodyStream, contentType || (getRes.ContentType || 'application/octet-stream'), key.split('/').pop());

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

      // 1. Chunking Strategy: Use structured pages if available, otherwise fallback to full text
      let chunksWithMetadata: any[] = [];
      if (extract.pages && extract.pages.length > 0) {
        console.log(`📑 Using ${extract.pages.length} structured pages for chunking...`);
        for (const page of extract.pages) {
          const pageChunks = chunkWithLegalStructure(page.text, { chunkSize: 2000, overlap: 200 });
          pageChunks.forEach(c => {
            c.pageNumber = page.page_number; // Force correct page number
          });
          chunksWithMetadata.push(...pageChunks);
        }
      } else {
        console.log('✂️ Chunking full text with legal structure analysis...');
        chunksWithMetadata = chunkWithLegalStructure(extract.text, { chunkSize: 2000, overlap: 200 });
      }

      if (chunksWithMetadata.length === 0) {
        console.log('⚠️ No chunks created');
        return;
      }

      // 2. Group Chunks by Page for Hierarchical Indexing
      const chunksByPage: Map<number, typeof chunksWithMetadata> = new Map();
      chunksWithMetadata.forEach(c => {
        const pg = c.pageNumber || 1;
        if (!chunksByPage.has(pg)) chunksByPage.set(pg, []);
        chunksByPage.get(pg)!.push(c);
      });

      console.log(`📂 Hierarchical Structure: ${chunksByPage.size} pages detected.`);

      // 3. Generate Embeddings for all fragments (Robust Batching)
      console.log('🧠 Generating embeddings for all fragments...');
      const vectors: number[][] = [];
      let modelVersion: string | undefined;
      
      try {
        const chunkTexts = chunksWithMetadata.map(c => c.text);
        const MAX_TOKENS_PER_REQUEST = 8192;
        const ESTIMATED_CHARS_PER_TOKEN = 2;
        const MAX_CHARS_PER_BATCH = (MAX_TOKENS_PER_REQUEST * ESTIMATED_CHARS_PER_TOKEN) * 0.4;
        
        const avgChunkSize = chunkTexts.length > 0 ? 
          chunkTexts.reduce((sum, t) => sum + t.length, 0) / chunkTexts.length : 2000;
        const maxBatchBySize = Math.max(1, Math.floor(MAX_CHARS_PER_BATCH / avgChunkSize));
        const EMBEDDING_BATCH_SIZE = Math.min(5, maxBatchBySize);

        for (let i = 0; i < chunkTexts.length; i += EMBEDDING_BATCH_SIZE) {
          const batch = chunkTexts.slice(i, i + EMBEDDING_BATCH_SIZE);
          const embedRes = await aiService.embed(batch);
          const batchVectors = Array.isArray(embedRes) ? embedRes.map(e => e.vector) : [embedRes.vector];
          vectors.push(...batchVectors);
          if (!modelVersion) {
             modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
          }
          optimizeMemory();
        }
      } catch (embedError) {
        console.error('❌ Embedding generation failed:', embedError);
        throw embedError;
      }

      // 3. Hierarchical Indexing
      console.log('🔍 Performing discovery-grade entity extraction and indexing...');
      const globalEntities = await extractEntitiesFromText(extract.text, 15000);
      
      const docIdForIndex = itemId || uuidv4();
      await indexDocument({
        doc_id: docIdForIndex,
        title: key.split('/').pop() || 'Untitled Document',
        tenant_id: (body as any).tenantId,
        doc_type: globalEntities.topics?.[0] || 'Legal Document',
        people_involved: globalEntities.people_involved,
        global_events: globalEntities.events,
        global_incidents: globalEntities.incidents,
        emails_involved: globalEntities.emails_involved,
        jurisdictions: globalEntities.jurisdictions,
        judiciary: globalEntities.judiciary,
        created_at: new Date().toISOString()
      });

      const now = new Date().toISOString();
      const s3Url = await getS3DownloadUrl(key, 86400, undefined, targetBucket);
      
      let totalIndexed = 0;
      for (const [pageNum, pageChunks] of chunksByPage.entries()) {
        const page_id = uuidv4();
        const pageText = pageChunks.map(c => c.text).join(' ');
        const pageEntities = await extractEntitiesFromText(pageText, 5000);
        
        await indexPage({
          page_id,
          doc_id: docIdForIndex,
          page_number: pageNum,
          summary: `Page ${pageNum} analysis`,
          events: pageEntities.events,
          incidents: pageEntities.incidents,
          people_involved: pageEntities.people_involved,
          emails_involved: pageEntities.emails_involved,
          ...pageEntities
        });

        for (const chunkData of pageChunks) {
          const chunk_id = uuidv4();
          const chunkIdx = chunksWithMetadata.indexOf(chunkData);
          const vector = vectors[chunkIdx] || new Array(1536).fill(0);

          await indexChunk({
            chunk_id,
            doc_id: docIdForIndex,
            page_id, // Link to Parent Page
            text: chunkData.text,
            page_number: pageNum,
            section_title: chunkData.sectionTitle,
            clause_number: chunkData.clauseNumber,
            embedding: vector,
            s3_url: s3Url,
            s3_key: key,
            created_at: now,
            // Inherit from page for precision search
            events: pageEntities.events,
            incidents: pageEntities.incidents,
            people_involved: pageEntities.people_involved,
            emails_involved: pageEntities.emails_involved
          }, targetIndex);
          totalIndexed++;
        }
      }
      console.log(`✅ Hierarchical Indexing Complete: ${totalIndexed} fragments stored.`);

      // Update stats
      this.processingStats.totalChunks += chunksWithMetadata.length;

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

      // Optimize memory after processing
      optimizeMemory();

      // Update job status to completed if jobId is provided
      if (jobId) {
        await jobStatusService.updateJobStatus(jobId, JobStage.COMPLETED).catch(err => {
          console.warn(`⚠️ Failed to update job status for ${jobId}:`, err.message);
        });
      }

      console.log('🎉 Document processing completed successfully');

    } catch (error: any) {
      const errorMsg = error?.message || String(error);

      // Use general corrupted PDF detection - catches all PDF-related errors
      if (isCorruptedPdfError(error)) {
        console.warn(`⚠️ Document has corrupted PDF structure (non-fatal): ${errorMsg}`);

        // Update item status if itemId is provided
        if (itemId) {
          try {
            const repo = AppDataSource.getRepository(UploadItem);
            const item = await repo.findOne({ where: { id: itemId } });
            if (item) {
              item.errorMessage = getCorruptedPdfMessage(error);
              await repo.save(item);
            }
          } catch (dbError: any) {
            console.error('❌ Error updating item status:', dbError.message);
          }
        }

        // Don't throw - allow worker to continue processing other messages
        return;
      }

      console.error('❌ Document processing error:', error);

      // Check if we should retry
      if (retryCount < maxRetries) {
        const newRetryCount = retryCount + 1;
        console.log(`🔄 Retrying document processing (attempt ${newRetryCount}/${maxRetries}):`, {
          key,
          error: error.message
        });

        // Re-queue the message with incremented retry count
        await enqueueIngest({
          type: 'INGEST_OBJECT',
          bucket,
          key,
          itemId,
          contentType,
          tenantId,
          userAccessList,
          retryCount: newRetryCount,
          maxRetries
        });

        console.log(`✅ Message re-queued for retry ${newRetryCount}/${maxRetries}`);
        return; // Don't throw error, message will be retried
      } else {
        // Max retries exceeded, mark as failed
        console.error(`❌ Max retries (${maxRetries}) exceeded for file: ${key}`);

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = `Document processing failed after ${maxRetries} attempts: ${error.message}`;
            await repo.save(item);
          }
        }

        // Don't throw error to avoid infinite retries
        console.log(`🗑️ File ${key} removed from processing after ${maxRetries} failed attempts`);
        return;
      }
    }
  }

  private async splitDocument(body: any): Promise<void> {
    const { bucket, key, itemId, tenantId, createdByUserId, userAccessList, pagesPerChunk, requiresOCR, ocrJobs, contentType, fileSizeBytes, userRole } = body;

    // Get role-based configuration
    const config = getConfigForRole(userRole);
    const targetBucket = bucket || config.bucket;

    console.log('🔪 Starting document splitting:', {
      bucket: targetBucket,
      key,
      itemId,
      userRole: userRole || 'default (admin)',
      pagesPerChunk,
      requiresOCR
    });

    try {

      const result = await splitDocumentIntoPageChunks({
        bucket: targetBucket,
        key,
        itemId,
        tenantId,
        userId: createdByUserId,
        pagesPerChunk: pagesPerChunk || 20,
        requiresOCR: requiresOCR || false,
        ocrJobs: ocrJobs || '1',
        contentType,
        fileSizeBytes
      });

      if (result.success) {
        console.log(`✅ Document split successfully: ${result.totalChunks} chunks created`);
      } else {
        // Check if this is a LARGEFILE error (don't throw, just return)
        const errorMsg = result.error || 'Document splitting failed';
        if (errorMsg.includes('exceeds 200MB processing limit')) {
          console.warn(`⚠️ File exceeds 200MB limit, job marked as LARGEFILE - message kept in queue`);
          // Return gracefully without throwing - message will not be deleted
          return;
        }
        // For other chunking failures, throw to prevent message deletion
        throw new Error(errorMsg);
      }

    } catch (error: any) {
      // Use general corrupted PDF detection - catches all PDF-related errors
      if (isCorruptedPdfError(error)) {
        console.warn(`⚠️ Document has corrupted PDF structure (chunking failed): ${error?.message || String(error)}`);

        // Update item status if itemId is provided
        if (itemId) {
          const repo = AppDataSource.getRepository(UploadItem);
          const item = await repo.findOne({ where: { id: itemId } });
          if (item) {
            item.errorMessage = getCorruptedPdfMessage(error);
            await repo.save(item);
          }
        }

        // Throw error to prevent message deletion - allows retry or manual handling
        throw error;
      }

      console.error('❌ Document splitting error:', error);

      // Update item status if itemId is provided
      if (itemId) {
        const repo = AppDataSource.getRepository(UploadItem);
        const item = await repo.findOne({ where: { id: itemId } });
        if (item) {
          item.errorMessage = `Document splitting failed: ${error.message}`;
          await repo.save(item);
        }
      }

      // Throw error to prevent message deletion - allows retry or manual handling
      throw error;
    }
  }

  private async processPageChunk(body: any): Promise<void> {
    const {
      bucket,
      key,
      jobId,
      chunkIndex,
      startPage,
      endPage,
      itemId,
      tenantId,
      createdByUserId,
      requiresOCR,
      ocrJobs,
      contentType,
      userRole,
      userAccessList
    } = body;

    // Get role-based configuration
    const config = getConfigForRole(userRole);
    const targetBucket = bucket || config.bucket;

    console.log(`🔧 Processing page chunk ${chunkIndex}:`, {
      jobId,
      key,
      userRole: userRole || 'default (admin)',
      bucket: targetBucket,
      startPage,
      endPage,
      requiresOCR
    });

    try {

      const result = await processPageChunk({
        bucket: targetBucket,
        key,
        jobId,
        chunkIndex,
        startPage,
        endPage,
        itemId,
        tenantId,
        userId: createdByUserId,
        requiresOCR: requiresOCR || false,
        ocrJobs: ocrJobs || '1',
        contentType
      });

      if (result.success) {
        console.log(`✅ Page chunk ${chunkIndex} processed successfully: ${result.chunksIndexed} chunks indexed`);
        this.processingStats.totalChunks += result.chunksIndexed;
      } else {
        // Don't throw - log the error and continue processing other chunks
        const errorMsg = result.error || 'Page chunk processing failed';
        console.warn(`⚠️ Page chunk ${chunkIndex} processing failed (non-fatal): ${errorMsg}`);
        // Update stats but don't throw - allow worker to continue
        this.processingStats.totalFailed += 1;
      }

    } catch (error: any) {
      const errorMsg = error?.message || String(error);

      // Use general corrupted PDF detection - catches all PDF-related errors
      if (isCorruptedPdfError(error)) {
        console.warn(`⚠️ Page chunk ${chunkIndex} has corrupted PDF structure (non-fatal): ${errorMsg.substring(0, 200)}`);
      } else {
        // For other errors, log but still don't throw to prevent worker from stopping
        console.error(`❌ Page chunk ${chunkIndex} processing error (non-fatal): ${errorMsg.substring(0, 200)}`);
      }

      // Always continue processing - don't throw for any error
      this.processingStats.totalFailed += 1;
      // Don't re-throw - allow worker to continue processing other messages
    }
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