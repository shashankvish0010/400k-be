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

const BUCKET = process.env.AWS_S3_BUCKET as string;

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

  async start() {
    if (this.running) return;
    await ensureIndices().catch((e) => console.warn('ensureIndices error', e.message));
    this.running = true;
    // eslint-disable-next-line no-console
    console.log('🧵 IngestionWorker started');
    this.loopPromise = this.loop();
  }

  stop() {
    this.running = false;
  }

  private async loop() {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    while (this.running) {
      try {
        // Single long-poll request, no overlapping intervals
        const messages = await receiveIngest(5, 20);
        if (!messages || messages.length === 0) {
          await sleep(1000);
          continue;
        }

        for (const m of messages) {
          const receipt = m.ReceiptHandle as string;
          try {
            const body = JSON.parse(m.Body || '{}');
            if (body.type !== 'INGEST_OBJECT') {
              await deleteMessage(receipt);
              continue;
            }
            await this.processObject(body).catch((e) => { throw e; });
            await deleteMessage(receipt);
          } catch (err: any) {
            // eslint-disable-next-line no-console
            console.error('IngestionWorker error', err?.message);
            // do not delete message to allow retry
          }
        }
      } catch {
        // transient error; small backoff
        await sleep(1000);
      }
    }
  }

  private async processObject(body: any) {
    const { bucket, key, itemId, contentType } = body as { bucket: string; key: string; itemId?: string; contentType?: string };
    // Ensure object exists
    try {
      await s3Client.send(new HeadObjectCommand({ Bucket: bucket || BUCKET, Key: key }));
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 404) throw new Error('Object not yet uploaded');
      throw e;
    }

    // Download
    const getRes = await s3Client.send(new GetObjectCommand({ Bucket: bucket || BUCKET, Key: key }));
    const bodyStream: any = (getRes as any).Body;
    const buf = await streamToBuffer(bodyStream);

    // Extract text
    const extract = await extractText(buf, contentType || (getRes.ContentType || 'application/octet-stream'), key.split('/').pop());
    if (!extract.text || extract.text.trim().length === 0) {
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

    // Chunk
    const chunks = simpleChunk(extract.text, { chunkSize: 2000, overlap: 200 });
    if (chunks.length === 0) return;

    // Embeddings (batch)
    const embedRes = await aiService.embed(chunks);
    const vectors = Array.isArray(embedRes) ? embedRes.map(e => e.vector) : [embedRes.vector];

    // Index
    const modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
    const now = new Date().toISOString();
    for (let i = 0; i < chunks.length; i++) {
      const chunk_id = uuidv4();
      await indexChunk({
        chunk_id,
        doc_id: itemId || key,
        text: chunks[i],
        knn_vector: vectors[i],
        model_version: String(modelVersion || ''),
        created_at: now,
      });
    }

    // Mark item success (optional)
    if (itemId) {
      const repo = AppDataSource.getRepository(UploadItem);
      const item = await repo.findOne({ where: { id: itemId } });
      if (item) {
        item.errorMessage = null;
        await repo.save(item);
      }
    }
  }
}

export const ingestionWorker = new IngestionWorker();
