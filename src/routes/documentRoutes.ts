import { Router } from 'express';
import multer from 'multer';
import { uploadBufferToS3 } from '../services/s3Service';
import { AppDataSource } from '../Database/config/database';
import { UploadBatch } from '../Database/models/UploadBatch';
import { UploadItem } from '../Database/models/UploadItem';
import { authenticateToken } from '../middleware/auth';
import { v4 as uuidv4 } from 'uuid';
import { enqueueIngest } from '../services/sqsService';

const router = Router();

const upload = multer({
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// Public upload endpoint: single file field name "document"
router.post('/upload', upload.single('document'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded. Use field name "document".' });
    }
    if (!process.env.AWS_S3_BUCKET) {
      return res.status(503).json({ success: false, message: 'S3 is not configured' });
    }

    const file = req.file;
    const objectKey = `documents/${uuidv4()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

    await uploadBufferToS3(objectKey, file.buffer, file.mimetype);

    // Record minimal batch/item for traceability
    const batchRepo = AppDataSource.getRepository(UploadBatch);
    const itemRepo = AppDataSource.getRepository(UploadItem);
    const batch = batchRepo.create({ status: 'partial', totalItems: 1, processedItems: 1, failedItems: 0, createdByUserId: null });
    await batchRepo.save(batch);
    const item = itemRepo.create({
      batch,
      originalFileName: file.originalname,
      objectKey,
      contentType: file.mimetype,
      contentLength: String(file.size),
      status: 'uploaded',
      errorMessage: null,
      presignedUrl: null,
    });
    await itemRepo.save(item);

    // Enqueue SQS for ingestion
    await enqueueIngest({ type: 'INGEST_OBJECT', bucket: process.env.AWS_S3_BUCKET as string, key: objectKey, itemId: item.id, contentType: file.mimetype, createdByUserId: null });

    return res.status(201).json({
      success: true,
      message: 'File uploaded successfully',
      data: {
        objectKey,
        contentType: file.mimetype,
        size: file.size,
        itemId: item.id,
        batchId: batch.id,
      },
    });
  } catch (error: any) {
    // eslint-disable-next-line no-console
    console.error('upload /documents/upload error', error);
    return res.status(500).json({ success: false, message: 'Upload failed', error: error?.message });
  }
});

// Protected routes (example placeholder)
router.use(authenticateToken);

router.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Document routes - coming soon'
  });
});

export default router; 