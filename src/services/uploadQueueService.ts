import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import { UploadBatch } from '../Database/models/UploadBatch';
import { s3Client } from './s3Service';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import logger from '../utils/logger';

const BUCKET = process.env.AWS_S3_BUCKET as string;

export class UploadQueueService {
  private intervalHandle: NodeJS.Timeout | null = null;
  private readonly pollMs: number;
  private running = false;

  constructor(pollMs = 5000) {
    this.pollMs = pollMs;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.intervalHandle = setInterval(() => this.tick().catch(() => {}), this.pollMs);
    // eslint-disable-next-line no-console
    logger.info('📋 UploadQueueService started');
  }

  stop() {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
    this.intervalHandle = null;
    this.running = false;
  }

  private async tick() {
    const itemRepo = AppDataSource.getRepository(UploadItem);
    const batchRepo = AppDataSource.getRepository(UploadBatch);

    // Find a small set of queued items and check if they have arrived in S3 (client uploaded via presigned URL)
    const queued = await itemRepo.find({ where: { status: 'queued' as any }, take: 25 });
    if (queued.length === 0) return;
    
    logger.info(`🔍 UploadQueueService: Checking ${queued.length} queued items...`);

    for (const item of queued) {
      try {
        logger.info(`🔍 Checking S3 for item: ${item.objectKey}`);
        const head = new HeadObjectCommand({ Bucket: BUCKET, Key: item.objectKey });
        await s3Client.send(head);
        // If succeeds, mark as uploaded
        logger.info(`✅ Item found in S3, marking as uploaded: ${item.objectKey}`);
        item.status = 'uploaded';
        item.errorMessage = null;
        await itemRepo.save(item);
      } catch (err: any) {
        // If not found, keep as queued. If other errors, mark failed.
        const code = err?.$metadata?.httpStatusCode;
        if (code && code >= 500) {
          // transient - skip
          continue;
        }
        if (err?.name && String(err.name).includes('NotFound')) {
          // not yet uploaded; ignore
          continue;
        }
        if (err?.$metadata?.httpStatusCode === 404) continue;
        item.status = 'failed';
        item.errorMessage = err?.message ?? 'Upload verification failed';
        await itemRepo.save(item);
      }
    }

    // Update batches
    const batches = await batchRepo.find();
    for (const b of batches) {
      const items = await itemRepo.find({ where: { batch: { id: b.id } } });
      const processed = items.filter(i => i.status === 'uploaded').length;
      const failed = items.filter(i => i.status === 'failed').length;
      const total = items.length;
      let status: 'pending' | 'processing' | 'completed' | 'failed' | 'partial' = 'pending';
      if (processed === total && total > 0) status = 'completed';
      else if (failed === total && total > 0) status = 'failed';
      else if (processed > 0) status = 'partial';
      else if (total > 0) status = 'processing';
      b.status = status;
      b.totalItems = total;
      b.processedItems = processed;
      b.failedItems = failed;
      await batchRepo.save(b);
    }
  }
}

export const uploadQueueService = new UploadQueueService(5000);
