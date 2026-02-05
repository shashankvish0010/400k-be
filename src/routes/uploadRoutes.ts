import { Router, Request, Response } from 'express';
import { initBatch, getBatch, requeueFailedItems, presignSingleItem, verifyItem } from '../Controllers/uploadFilesController';
import { authenticateToken } from '../middleware/auth';
import { getPresignedPutUrl } from '../services/s3Service';
import { enqueueIngest } from '../services/sqsService';
import { v4 as uuidv4 } from 'uuid';
import logger from '../utils/logger';
import { jobStatusService, JobStage } from '../services/jobStatusService';
import { getS3BucketForRole } from '../utils/roleBasedConfig';

const router = Router();

interface AuthenticatedRequest extends Request {
  user?: {
    tenantId?: string;
    userId?: string;
  };
}

router.post('/batch', initBatch);
router.get('/batch/:batchId', getBatch);
router.post('/batch/:batchId/requeue-failed', requeueFailedItems);
router.post('/item/:itemId/presign', presignSingleItem);
router.post('/item/:itemId/verify', verifyItem);

// New: Direct S3 upload with presigned URL (for large files)
router.post('/presigned-large', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { fileName, contentType, fileSize, folderPath, isFolderUpload } = req.body;

    if (!fileName || !contentType) {
      return res.status(400).json({
        success: false,
        message: 'fileName and contentType are required'
      });
    }

    // Validate file size (max 1GB for large files)
    const MAX_LARGE_FILE_SIZE = 1024 * 1024 * 1024; // 1GB
    if (fileSize && fileSize > MAX_LARGE_FILE_SIZE) {
      return res.status(400).json({
        success: false,
        message: `File size exceeds maximum limit of ${MAX_LARGE_FILE_SIZE / (1024 * 1024 * 1024)}GB`
      });
    }

    // Validate content type (only PDFs for large file OCR)
    if (contentType !== 'application/pdf') {
      return res.status(400).json({
        success: false,
        message: 'Only PDF files are supported for large file processing'
      });
    }

    // Generate unique key for S3 with folder structure
    const fileId = uuidv4();
    const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const normalizedFolderPath = folderPath && !folderPath.endsWith('/') ? folderPath + '/' : (folderPath || '');

    // Folders go to root, individual files go to large-files/
    const objectKey = isFolderUpload
      ? `${normalizedFolderPath}${fileId}-${sanitizedFileName}`
      : `large-files/${normalizedFolderPath}${fileId}-${sanitizedFileName}`;

    // Create job tracking for this upload
    const jobId = await jobStatusService.createJob({
      objectKey,
      fileName: sanitizedFileName,
      tenantId: req.user?.tenantId || 'default',
      userId: req.user?.userId,
      fileSize,
      contentType
    });

    // Get user role for bucket selection
    const userRole = (req as any).user?.role;
    const bucket = getS3BucketForRole(userRole);

    // Generate presigned URL for upload (15 minutes expiry)
    const uploadUrl = await getPresignedPutUrl(objectKey, contentType, 900, bucket);

    const fileSizeMB = fileSize ? Math.round(fileSize / 1024 / 1024) : 0;
    logger.info(`✅ Presigned URL: ${fileSizeMB}MB, ${contentType}, jobId: ${jobId}`);

    return res.json({
      success: true,
      data: {
        uploadUrl,
        objectKey,
        fileId,
        jobId,
        expiresIn: 900 // 15 minutes
      }
    });

  } catch (error: any) {
    logger.error('❌ Failed to generate presigned URL:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate upload URL',
      error: error.message
    });
  }
});

// New: Trigger processing after direct S3 upload
router.post('/trigger-processing', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { objectKey, fileSize, requiresOCR, contentType, jobId: providedJobId } = req.body;

    if (!objectKey) {
      return res.status(400).json({
        success: false,
        message: 'objectKey is required'
      });
    }

    const fileSizeMB = fileSize ? Math.round(fileSize / 1024 / 1024) : 0;

    // Determine content type from file extension if not provided
    const detectedContentType = contentType || (() => {
      const ext = objectKey.toLowerCase();
      if (ext.endsWith('.pdf')) return 'application/pdf';
      if (ext.endsWith('.tif') || ext.endsWith('.tiff')) return 'image/tiff';
      if (ext.endsWith('.jpg') || ext.endsWith('.jpeg')) return 'image/jpeg';
      if (ext.endsWith('.png')) return 'image/png';
      if (ext.endsWith('.txt')) return 'text/plain';
      if (ext.endsWith('.csv')) return 'text/csv';
      if (ext.endsWith('.doc') || ext.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      return 'application/octet-stream';
    })();

    // Determine file type
    const isPdf = detectedContentType === 'application/pdf' || objectKey.toLowerCase().endsWith('.pdf');
    const isImageFile = detectedContentType.startsWith('image/');
    const isTextFile = detectedContentType === 'text/plain' || detectedContentType === 'text/csv' || objectKey.toLowerCase().match(/\.(txt|csv)$/);
    const isLargeFile = fileSizeMB > 200 || requiresOCR;

    // Only use page-level pipeline for large PDFs (never for text files, images, or CSV)
    const usePageLevelPipeline = isLargeFile && isPdf && !isTextFile && !isImageFile;

    logger.info(`📤 Processing: ${fileSizeMB}MB, OCR: ${requiresOCR}, Type: ${detectedContentType}, PDF: ${isPdf}, Text: ${isTextFile}, Image: ${isImageFile}, UsePageLevel: ${usePageLevelPipeline}`);

    // Determine processing type based on file characteristics
    let processingType: 'INGEST_OBJECT' | 'PROCESS_LARGE_PDF' | 'PROCESS_MANY_PAGES_PDF' | 'PROCESS_IMAGE' | 'SPLIT_DOCUMENT' = 'INGEST_OBJECT';

    if (isImageFile) {
      // Images use GPT-4 Vision
      processingType = 'PROCESS_IMAGE';
    } else if (isPdf && usePageLevelPipeline) {
      // Large PDFs use synchronous page-by-page OCR pipeline (downloads, splits, processes)
      processingType = 'PROCESS_MANY_PAGES_PDF';
    } else {
      // Everything else (small PDFs, TXT, CSV, DOCX) uses standard processing
      // TXT and CSV can be read directly, no splitting needed
      processingType = 'INGEST_OBJECT';
    }

    // Use provided jobId or create new one (for backward compatibility)
    let jobId = providedJobId;
    if (!jobId) {
      const fileName = objectKey.split('/').pop() || objectKey;
      jobId = await jobStatusService.createJob({
        objectKey,
        fileName,
        tenantId: req.user?.tenantId || 'default',
        userId: req.user?.userId,
        fileSize,
        contentType: detectedContentType
      });
    }

    // Update job status to queued
    await jobStatusService.updateJobStatus(jobId, JobStage.QUEUED);

    // Get user role for bucket selection
    const userRole = (req as any).user?.role;
    const bucket = getS3BucketForRole(userRole);

    // Queue for processing
    await enqueueIngest({
      type: processingType as any,
      bucket: bucket,
      key: objectKey,
      contentType: detectedContentType,
      tenantId: req.user?.tenantId,
      createdByUserId: req.user?.userId,
      userRole,
      requiresOCR,
      pagesPerChunk: 20, // Process 20 pages at a time
      ocrJobs: '1', // Single thread for low memory per worker
      imageType: isImageFile ? detectedContentType : undefined,
      fileSizeBytes: fileSize,
      retryCount: 0, // Start with 0 retries
      maxRetries: 3, // Maximum 3 attempts
      jobId // Pass jobId to worker
    });

    logger.info('✅ Queued successfully');

    return res.json({
      success: true,
      message: usePageLevelPipeline
        ? 'Large file queued for parallel processing. Multiple workers will process this file simultaneously.'
        : isLargeFile
          ? 'File queued for processing. This may take several minutes.'
          : 'File queued for processing',
      data: {
        objectKey,
        jobId,
        processingType: usePageLevelPipeline ? 'page-level-parallel' : isLargeFile ? 'large-pdf-ocr' : 'standard',
        estimatedTime: usePageLevelPipeline
          ? `${Math.ceil(fileSizeMB / 50)} minutes (with 10 workers)`
          : isLargeFile
            ? `${Math.ceil(fileSizeMB / 10)} minutes`
            : '1-2 minutes'
      }
    });

  } catch (error: any) {
    logger.error('❌ Failed to trigger processing:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to trigger processing',
      error: error.message
    });
  }
});

export default router; 