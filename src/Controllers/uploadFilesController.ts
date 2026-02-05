import { Request, Response } from 'express';
import { AppDataSource } from '../Database/config/database';
import { UploadBatch } from '../Database/models/UploadBatch';
import { UploadItem } from '../Database/models/UploadItem';
import { getPresignedPutUrl, s3Client } from '../services/s3Service';
import { v4 as uuidv4 } from 'uuid';
import { enqueueIngest } from '../services/sqsService';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import logger from '../utils/logger';
import { getS3BucketForRole } from '../utils/roleBasedConfig';

const MAX_ITEMS_PER_BATCH = 50;
const ALLOWED_CONTENT_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/calendar',
  'text/plain',
  'text/csv',
  // Image file types
  'image/tiff',
  'image/jpeg',
  'image/png',
]);

const sanitizeFileName = (name: string): string => name.replace(/[^a-zA-Z0-9._-]/g, '_');

export const initBatch = async (req: Request, res: Response) => {
  try {
    if (!process.env.AWS_S3_BUCKET || !process.env.AWS_REGION) {
      return res.status(503).json({ success: false, message: 'S3 is not configured' });
    }

    const { items, createdByUserId } = req.body as {
      items: Array<{ fileName: string; contentType: string; contentLength?: number | string; folderPath?: string }>; createdByUserId?: string
    };

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items must be a non-empty array' });
    }
    if (items.length > MAX_ITEMS_PER_BATCH) {
      return res.status(400).json({ success: false, message: `items cannot exceed ${MAX_ITEMS_PER_BATCH}` });
    }

    // Validate items
    for (const it of items) {
      if (!it.fileName || !it.contentType) {
        return res.status(400).json({ success: false, message: 'fileName and contentType are required for each item' });
      }
      if (!ALLOWED_CONTENT_TYPES.has(it.contentType)) {
        return res.status(400).json({ success: false, message: `Unsupported contentType: ${it.contentType}` });
      }
    }

    const batchRepo = AppDataSource.getRepository(UploadBatch);
    const itemRepo = AppDataSource.getRepository(UploadItem);

    const batch = batchRepo.create({
      createdByUserId: createdByUserId || null,
      status: 'pending',
      totalItems: items.length,
      processedItems: 0,
      failedItems: 0,
    });
    await batchRepo.save(batch);

    const datePrefix = new Date().toISOString().slice(0, 10);
    const presignResults: Array<{ itemId: string; objectKey: string; presignedUrl: string; expiresIn: number }> = [];

    for (const it of items) {
      // Extract folder path and file name
      const folderPath = it.folderPath || '';
      const normalizedFolderPath = folderPath && !folderPath.endsWith('/') ? folderPath + '/' : folderPath;
      const fileName = sanitizeFileName(it.fileName);

      // Create object key with folder structure
      const objectKey = `uploads/${normalizedFolderPath}${datePrefix}/${uuidv4()}-${fileName}`;

      // Extract parent path for quick queries
      const parentPath = normalizedFolderPath ?
        (normalizedFolderPath.split('/').slice(0, -1).join('/') + '/') : null;

      const item = itemRepo.create({
        batch,
        originalFileName: it.fileName,
        objectKey,
        contentType: it.contentType,
        contentLength: String(it.contentLength ?? 0),
        status: 'queued',
        folderPath: normalizedFolderPath,
        fileName: fileName,
        parentPath: parentPath,
        isFolder: false,
      });
      await itemRepo.save(item);
      // Get user role for bucket selection
      const userRole = (req as any).user?.role;
      const bucket = getS3BucketForRole(userRole);

      const presignedUrl = await getPresignedPutUrl(objectKey, it.contentType, 15 * 60, bucket);
      item.presignedUrl = presignedUrl;
      await itemRepo.save(item);
      presignResults.push({ itemId: item.id, objectKey, presignedUrl, expiresIn: 15 * 60 });

      // Enqueue ingestion so the worker will process when the object is present in S3
      await enqueueIngest({ type: 'INGEST_OBJECT', bucket, key: objectKey, itemId: item.id, contentType: it.contentType, createdByUserId, userRole });
    }

    return res.status(201).json({
      success: true,
      message: 'Batch initialized',
      data: { batchId: batch.id, items: presignResults },
    });
  } catch (error: any) {
    logger.error('initBatch error', error);
    return res.status(500).json({ success: false, message: 'Failed to initialize batch', error: error?.message });
  }
};

export const getBatch = async (req: Request, res: Response) => {
  try {
    const { batchId } = req.params as { batchId: string };
    const batchRepo = AppDataSource.getRepository(UploadBatch);
    const itemRepo = AppDataSource.getRepository(UploadItem);

    const batch = await batchRepo.findOne({ where: { id: batchId } });
    if (!batch) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }
    const items = await itemRepo.find({ where: { batch: { id: batchId } }, order: { createdAt: 'ASC' } as any });

    // Compute status summary
    const processedItems = items.filter(i => i.status === 'uploaded').length;
    const failedItems = items.filter(i => i.status === 'failed').length;
    const pendingItems = items.length - processedItems - failedItems;
    let status: 'pending' | 'processing' | 'completed' | 'failed' | 'partial' = 'pending';
    if (processedItems === items.length) status = 'completed';
    else if (failedItems === items.length) status = 'failed';
    else if (processedItems > 0) status = 'partial';
    else if (pendingItems > 0) status = 'processing';

    // Optionally update batch summary
    batch.status = status;
    batch.totalItems = items.length;
    batch.processedItems = processedItems;
    batch.failedItems = failedItems;
    await batchRepo.save(batch);

    return res.json({ success: true, message: 'Batch retrieved', data: { batch, items } });
  } catch (error: any) {
    logger.error('getBatch error', error);
    return res.status(500).json({ success: false, message: 'Failed to get batch', error: error?.message });
  }
};

export const requeueFailedItems = async (req: Request, res: Response) => {
  try {
    const { batchId } = req.params as { batchId: string };
    const itemRepo = AppDataSource.getRepository(UploadItem);
    const items = await itemRepo.find({ where: { batch: { id: batchId } } });

    const toRequeue = items.filter(i => i.status === 'failed');
    if (toRequeue.length === 0) {
      return res.status(400).json({ success: false, message: 'No failed items to requeue' });
    }

    const userRole = (req as any).user?.role;
    const bucket = getS3BucketForRole(userRole);

    const results: Array<{ itemId: string; objectKey: string; presignedUrl: string; expiresIn: number }> = [];
    for (const item of toRequeue) {
      const presignedUrl = await getPresignedPutUrl(item.objectKey, item.contentType, 15 * 60, bucket);
      item.status = 'queued';
      item.errorMessage = null;
      item.presignedUrl = presignedUrl;
      await itemRepo.save(item);
      results.push({ itemId: item.id, objectKey: item.objectKey, presignedUrl, expiresIn: 15 * 60 });
    }

    return res.json({ success: true, message: 'Requeued failed items', data: { items: results } });
  } catch (error: any) {
    logger.error('requeueFailedItems error', error);
    return res.status(500).json({ success: false, message: 'Failed to requeue items', error: error?.message });
  }
};

export const presignSingleItem = async (req: Request, res: Response) => {
  try {
    const { itemId } = req.params as { itemId: string };
    const itemRepo = AppDataSource.getRepository(UploadItem);
    const item = await itemRepo.findOne({ where: { id: itemId } });
    if (!item) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }
    const userRole = (req as any).user?.role;
    const bucket = getS3BucketForRole(userRole);

    const presignedUrl = await getPresignedPutUrl(item.objectKey, item.contentType, 15 * 60, bucket);
    item.presignedUrl = presignedUrl;
    item.status = 'queued';
    item.errorMessage = null;
    await itemRepo.save(item);
    return res.json({ success: true, message: 'Presigned URL generated', data: { itemId: item.id, presignedUrl } });
  } catch (error: any) {
    logger.error('presignSingleItem error', error);
    return res.status(500).json({ success: false, message: 'Failed to presign item', error: error?.message });
  }
};

export const verifyItem = async (req: Request, res: Response) => {
  try {
    const { itemId } = req.params as { itemId: string };
    const itemRepo = AppDataSource.getRepository(UploadItem);
    const item = await itemRepo.findOne({ where: { id: itemId } });
    if (!item) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    // Get user role for bucket selection
    const userRole = (req as any).user?.role;
    const BUCKET = getS3BucketForRole(userRole);

    try {
      const head = new HeadObjectCommand({ Bucket: BUCKET, Key: item.objectKey });
      await s3Client.send(head);
      item.status = 'uploaded';
      item.errorMessage = null;
      await itemRepo.save(item);
      return res.json({ success: true, message: 'Item verified', data: { itemId: item.id, status: item.status } });
    } catch (err: any) {
      const code = err?.$metadata?.httpStatusCode;
      if (code === 404) {
        return res.status(404).json({ success: false, message: 'Object not found in S3 yet' });
      }
      return res.status(500).json({ success: false, message: 'Verification failed', error: err?.message });
    }
  } catch (error: any) {
    logger.error('verifyItem error', error);
    return res.status(500).json({ success: false, message: 'Failed to verify item', error: error?.message });
  }
};
