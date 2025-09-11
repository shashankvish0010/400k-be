import { Router, Request, Response } from 'express';
import multer from 'multer';
import { uploadBufferToS3 } from '../services/s3Service';
import { AppDataSource } from '../Database/config/database';
import { UploadBatch } from '../Database/models/UploadBatch';
import { UploadItem } from '../Database/models/UploadItem';
import { authenticateToken } from '../middleware/auth';
import { v4 as uuidv4 } from 'uuid';
import { enqueueIngest } from '../services/sqsService';
import { 
  searchChunksByVector, 
  searchChunksByText, 
  searchChunksHybrid, 
  searchDocuments, 
  getDocumentChunks, 
  deleteDocumentChunks, 
  getSearchStats,
  SearchOptions 
} from '../services/searchService';
import aiService from '../services/aiService';

// Extend Request type to include user
interface AuthenticatedRequest extends Request {
  user?: {
    tenantId?: string;
    userId?: string;
  };
}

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

// Search endpoints
router.post('/search/vector', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { query, options = {} } = req.body;
    
    if (!query) {
      return res.status(400).json({ 
        success: false, 
        message: 'Query is required' 
      });
    }

    // Generate embedding for the query
    const embedding = await aiService.embed(query);
    const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;

    // Search using vector similarity
    const results = await searchChunksByVector(queryVector, {
      ...options,
      tenantId: req.user?.tenantId
    });

    return res.json({
      success: true,
      data: {
        results,
        total: results.length,
        query: query
      }
    });
  } catch (error: any) {
    console.error('Vector search error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Vector search failed', 
      error: error?.message 
    });
  }
});

router.post('/search/text', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { query, options = {} } = req.body;
    
    if (!query) {
      return res.status(400).json({ 
        success: false, 
        message: 'Query is required' 
      });
    }

    // Search using text matching
    const results = await searchChunksByText(query, {
      ...options,
      tenantId: req.user?.tenantId
    });

    return res.json({
      success: true,
      data: {
        results,
        total: results.length,
        query: query
      }
    });
  } catch (error: any) {
    console.error('Text search error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Text search failed', 
      error: error?.message 
    });
  }
});

router.post('/search/hybrid', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { query, options = {} } = req.body;
    
    if (!query) {
      return res.status(400).json({ 
        success: false, 
        message: 'Query is required' 
      });
    }

    // Generate embedding for the query
    const embedding = await aiService.embed(query);
    const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;

    // Search using hybrid approach (vector + text)
    const results = await searchChunksHybrid(queryVector, query, {
      ...options,
      tenantId: req.user?.tenantId
    });

    return res.json({
      success: true,
      data: {
        results,
        total: results.length,
        query: query
      }
    });
  } catch (error: any) {
    console.error('Hybrid search error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Hybrid search failed', 
      error: error?.message 
    });
  }
});

router.post('/search/documents', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { query, options = {} } = req.body;
    
    if (!query) {
      return res.status(400).json({ 
        success: false, 
        message: 'Query is required' 
      });
    }

    // Search documents by metadata
    const results = await searchDocuments(query, {
      ...options,
      tenantId: req.user?.tenantId
    });

    return res.json({
      success: true,
      data: {
        results,
        total: results.length,
        query: query
      }
    });
  } catch (error: any) {
    console.error('Document search error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Document search failed', 
      error: error?.message 
    });
  }
});

router.get('/search/document/:docId/chunks', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { docId } = req.params;
    const { size = 100, includeMetadata = false } = req.query;

    // Get all chunks for a specific document
    const results = await getDocumentChunks(docId, {
      size: Number(size),
      tenantId: req.user?.tenantId,
      includeMetadata: includeMetadata === 'true'
    });

    return res.json({
      success: true,
      data: {
        results,
        total: results.length,
        docId: docId
      }
    });
  } catch (error: any) {
    console.error('Get document chunks error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get document chunks', 
      error: error?.message 
    });
  }
});

router.delete('/search/document/:docId/chunks', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { docId } = req.params;

    // Delete all chunks for a specific document
    await deleteDocumentChunks(docId, req.user?.tenantId);

    return res.json({
      success: true,
      message: `All chunks for document ${docId} have been deleted`
    });
  } catch (error: any) {
    console.error('Delete document chunks error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to delete document chunks', 
      error: error?.message 
    });
  }
});

router.get('/search/stats', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    // Get search statistics
    const stats = await getSearchStats();

    return res.json({
      success: true,
      data: stats
    });
  } catch (error: any) {
    console.error('Get search stats error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get search statistics', 
      error: error?.message 
    });
  }
});

export default router; 