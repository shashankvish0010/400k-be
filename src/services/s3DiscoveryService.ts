import { AppDataSource } from '../Database/config/database';
import { S3DocumentManifest, ManifestStatus } from '../Database/models/S3DocumentManifest';
import { s3Client } from './s3Service';
import { HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { sqsClient, SQS_QUEUE_URL } from './sqsService';
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { IngestMessageBody } from './sqsService';
import logger from '../utils/logger';

const BUCKET_NAME = process.env.AWS_S3_BUCKET as string;

/**
 * Get S3 object metadata (etag, size, content-type)
 */
export async function getS3ObjectMetadata(s3Key: string): Promise<{
  etag: string | null;
  size: number | null;
  contentType: string | null;
  versionId: string | null;
}> {
  try {
    const command = new HeadObjectCommand({
      Bucket: BUCKET_NAME,
      Key: s3Key
    });
    
    const response = await s3Client.send(command);
    
    return {
      etag: response.ETag ? response.ETag.replace(/"/g, '') : null,
      size: response.ContentLength || null,
      contentType: response.ContentType || null,
      versionId: response.VersionId || null
    };
  } catch (error: any) {
    logger.warn(`⚠️ Failed to get metadata for ${s3Key}:`, error.message);
    return {
      etag: null,
      size: null,
      contentType: null,
      versionId: null
    };
  }
}

/**
 * Claim a batch of pending documents for processing using FOR UPDATE SKIP LOCKED
 * This allows multiple workers to claim different batches concurrently
 */
export async function claimBatchForProcessing(batchSize: number = 100): Promise<S3DocumentManifest[]> {
  const manifestRepo = AppDataSource.getRepository(S3DocumentManifest);
  
  // Use raw SQL with FOR UPDATE SKIP LOCKED for PostgreSQL
  // This allows multiple workers to claim different batches without blocking
  const query = `
    SELECT * FROM s3_document_manifest
    WHERE status = 'pending'
    ORDER BY created_at ASC
    LIMIT $1
    FOR UPDATE SKIP LOCKED
  `;
  
  const documents = await manifestRepo.query(query, [batchSize]);
  
  if (documents.length === 0) {
    return [];
  }
  
  // Update status to processing
  const ids = documents.map((d: S3DocumentManifest) => d.doc_id);
  await manifestRepo
    .createQueryBuilder()
    .update(S3DocumentManifest)
    .set({ status: 'processing' })
    .where('doc_id IN (:...ids)', { ids })
    .execute();
  
  // Convert raw results to entities
  return documents.map((doc: any) => manifestRepo.create(doc));
}

/**
 * Enqueue a batch of documents to SQS using SendMessageBatch (max 10 per call)
 */
export async function enqueueBatchToSQS(documents: S3DocumentManifest[]): Promise<{
  successful: number;
  failed: number;
}> {
  if (!SQS_QUEUE_URL) {
    throw new Error('SQS_QUEUE_URL not configured');
  }
  
  let successful = 0;
  let failed = 0;
  
  // SQS SendMessageBatch allows max 10 messages per call
  const batchSize = 10;
  
  for (let i = 0; i < documents.length; i += batchSize) {
    const batch = documents.slice(i, i + batchSize);
    
    try {
      const entries = batch.map((doc, index) => {
        const messageBody: IngestMessageBody = {
          type: 'SPLIT_DOCUMENT',
          bucket: BUCKET_NAME,
          key: doc.s3_key,
          contentType: doc.content_type || undefined,
          requiresOCR: true, // Default to OCR for migration
          pagesPerChunk: 20,
          ocrJobs: '1',
          fileSizeBytes: doc.file_size_bytes ? parseInt(doc.file_size_bytes) : undefined,
          retryCount: 0,
          maxRetries: 3
        };
        
        return {
          Id: `${doc.doc_id}-${index}`,
          MessageBody: JSON.stringify(messageBody)
        };
      });
      
      const command = new SendMessageBatchCommand({
        QueueUrl: SQS_QUEUE_URL,
        Entries: entries
      });
      
      const response = await sqsClient.send(command);
      
      // Count successful and failed
      if (response.Successful) {
        successful += response.Successful.length;
      }
      if (response.Failed) {
        failed += response.Failed.length;
        logger.error(`❌ Failed to enqueue ${response.Failed.length} messages:`, response.Failed);
      }
      
      // Small delay to avoid throttling
      if (i + batchSize < documents.length) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error: any) {
      logger.error(`❌ Error enqueueing batch ${i}-${i + batchSize}:`, error);
      failed += batch.length;
    }
  }
  
  return { successful, failed };
}

/**
 * Update manifest status after processing
 */
export async function updateManifestStatus(
  docId: string,
  status: ManifestStatus,
  error?: string
): Promise<void> {
  const manifestRepo = AppDataSource.getRepository(S3DocumentManifest);
  const doc = await manifestRepo.findOne({ where: { doc_id: docId } });
  
  if (!doc) {
    logger.warn(`⚠️ Manifest entry not found: ${docId}`);
    return;
  }
  
  doc.status = status;
  doc.last_error = error || null;
  doc.try_count += 1;
  
  if (status === 'indexed') {
    doc.indexed_at = new Date();
  }
  
  await manifestRepo.save(doc);
}

/**
 * Create or update manifest entry
 */
export async function upsertManifestEntry(
  s3Key: string,
  status: ManifestStatus = 'pending',
  metadata?: {
    etag?: string | null;
    size?: number | null;
    contentType?: string | null;
    versionId?: string | null;
  }
): Promise<S3DocumentManifest> {
  const manifestRepo = AppDataSource.getRepository(S3DocumentManifest);
  
  // Check if exists
  let doc = await manifestRepo.findOne({ where: { s3_key: s3Key } });
  
  if (doc) {
    // Update existing entry
    if (metadata) {
      if (metadata.etag !== undefined) doc.s3_etag = metadata.etag;
      if (metadata.size !== undefined) doc.file_size_bytes = metadata.size ? String(metadata.size) : null;
      if (metadata.contentType !== undefined) doc.content_type = metadata.contentType;
      if (metadata.versionId !== undefined) doc.s3_version_id = metadata.versionId;
    }
    // Only update status if it's not already indexed (idempotency)
    if (doc.status !== 'indexed' || status === 'indexed') {
      doc.status = status;
    }
    await manifestRepo.save(doc);
    return doc;
  } else {
    // Create new entry
    doc = manifestRepo.create({
      s3_key: s3Key,
      status: status,
      s3_etag: metadata?.etag || null,
      file_size_bytes: metadata?.size ? String(metadata.size) : null,
      content_type: metadata?.contentType || null,
      s3_version_id: metadata?.versionId || null
    });
    return await manifestRepo.save(doc);
  }
}

/**
 * Bulk insert manifest entries (for seeding from S3 Inventory or ListObjects)
 */
export async function bulkInsertManifestEntries(
  entries: Array<{
    s3Key: string;
    etag?: string | null;
    size?: number | null;
    contentType?: string | null;
    versionId?: string | null;
    status?: ManifestStatus;
  }>,
  batchSize: number = 1000
): Promise<number> {
  const manifestRepo = AppDataSource.getRepository(S3DocumentManifest);
  let inserted = 0;
  
  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize);
    
    // Check which ones already exist
    const s3Keys = batch.map(e => e.s3Key);
    const existing = await manifestRepo.find({
      where: s3Keys.map(key => ({ s3_key: key }))
    });
    const existingKeys = new Set(existing.map(e => e.s3_key));
    
    // Insert only new ones
    const toInsert = batch
      .filter(e => !existingKeys.has(e.s3Key))
      .map(e => manifestRepo.create({
        s3_key: e.s3Key,
        s3_etag: e.etag || null,
        file_size_bytes: e.size ? String(e.size) : null,
        content_type: e.contentType || null,
        s3_version_id: e.versionId || null,
        status: e.status || 'pending'
      }));
    
    if (toInsert.length > 0) {
      await manifestRepo.save(toInsert);
      inserted += toInsert.length;
    }
  }
  
  return inserted;
}

