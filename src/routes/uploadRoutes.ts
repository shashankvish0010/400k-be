import { Router, Request, Response } from 'express';
import { initBatch, getBatch, requeueFailedItems, presignSingleItem, verifyItem } from '../Controllers/uploadFilesController';
import { authenticateToken } from '../middleware/auth';
import { getPresignedPutUrl } from '../services/s3Service';
import { enqueueIngest } from '../services/sqsService';
import { v4 as uuidv4 } from 'uuid';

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
    
    // Generate presigned URL for upload (15 minutes expiry)
    const uploadUrl = await getPresignedPutUrl(objectKey, contentType, 900);
    
    const fileSizeMB = fileSize ? Math.round(fileSize / 1024 / 1024) : 0;
    console.log(`✅ Presigned URL: ${fileSizeMB}MB, ${contentType}`);
    
    return res.json({
      success: true,
      data: {
        uploadUrl,
        objectKey,
        fileId,
        expiresIn: 900 // 15 minutes
      }
    });
    
  } catch (error: any) {
    console.error('❌ Failed to generate presigned URL:', error);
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
    const { objectKey, fileSize, requiresOCR, contentType } = req.body;
    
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
      return 'application/octet-stream';
    })();
    
    // Determine if this is a large file that needs special processing
    // Use chunked processing for:
    // 1. Files > 100MB (size-based)
    // 2. Files that require OCR (user-specified)
    // 3. PDFs with > 50 pages (page-based chunking)
    const isLargeFile = fileSizeMB > 100 || requiresOCR;
    const isImageFile = detectedContentType.startsWith('image/');
    const needsChunkedProcessing = isLargeFile;
    
    console.log(`📤 Processing: ${fileSizeMB}MB, OCR: ${requiresOCR}`);
    
    // Determine processing type based on file characteristics
    let processingType: 'INGEST_OBJECT' | 'PROCESS_LARGE_PDF' | 'PROCESS_MANY_PAGES_PDF' | 'PROCESS_IMAGE' = 'INGEST_OBJECT';
    
    if (isImageFile) {
      processingType = 'PROCESS_IMAGE';
    } else if (isLargeFile) {
      processingType = 'PROCESS_LARGE_PDF';
    } else if (detectedContentType === 'application/pdf') {
      // For PDFs, we'll check page count in the worker
      // If > 50 pages, use PROCESS_MANY_PAGES_PDF
      processingType = 'PROCESS_MANY_PAGES_PDF';
    }
    
    // Queue for processing
    await enqueueIngest({
      type: processingType,
      bucket: process.env.AWS_S3_BUCKET as string,
      key: objectKey,
      contentType: detectedContentType,
      tenantId: req.user?.tenantId,
      createdByUserId: req.user?.userId,
      requiresOCR,
      pagesPerChunk: 50, // Process 50 pages at a time
      ocrJobs: '1', // Single thread for low memory
      imageType: isImageFile ? detectedContentType : undefined,
      retryCount: 0, // Start with 0 retries
      maxRetries: 3 // Maximum 3 attempts
    });
    
    console.log('✅ Queued successfully');
    
    return res.json({
      success: true,
      message: isLargeFile 
        ? 'Large file queued for processing. This may take several minutes.'
        : 'File queued for processing',
      data: {
        objectKey,
        processingType: isLargeFile ? 'large-pdf-ocr' : 'standard',
        estimatedTime: isLargeFile ? `${Math.ceil(fileSizeMB / 10)} minutes` : '1-2 minutes'
      }
    });
    
  } catch (error: any) {
    console.error('❌ Failed to trigger processing:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to trigger processing',
      error: error.message
    });
  }
});

export default router; 