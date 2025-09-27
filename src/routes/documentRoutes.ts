import { Router, Request, Response } from 'express';
import multer from 'multer';
import { uploadBufferToS3, getS3DownloadUrl, generateS3Url, s3Client } from '../services/s3Service';
import { AppDataSource } from '../Database/config/database';
import { UploadBatch } from '../Database/models/UploadBatch';
import { UploadItem } from '../Database/models/UploadItem';
import { authenticateToken } from '../middleware/auth';
import { v4 as uuidv4 } from 'uuid';
import { enqueueIngest } from '../services/sqsService';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { 
  searchChunksByVector, 
  searchChunksByText, 
  searchChunksHybrid, 
  searchDocuments, 
  getDocumentChunks, 
  deleteDocumentChunks, 
  getSearchStats,
  getAllChunksForReindexing,
  updateChunkS3Url,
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
  limits: { fileSize: 250 * 1024 * 1024 }, // 200MB for large files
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

// Generate presigned download URL for a file
router.post('/download-url', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { s3Key, expiresIn = 3600 } = req.body;
    
    if (!s3Key) {
      return res.status(400).json({ 
        success: false, 
        message: 'S3 key is required' 
      });
    }

    // Generate presigned download URL
    const downloadUrl = await getS3DownloadUrl(s3Key, expiresIn);

    return res.json({
      success: true,
      data: {
        downloadUrl,
        s3Key,
        expiresIn
      }
    });
  } catch (error: any) {
    console.error('Generate download URL error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to generate download URL', 
      error: error?.message 
    });
  }
});

// Summarize a document
router.post('/summarize', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { s3Key, fileName } = req.body;
    
    if (!s3Key) {
      return res.status(400).json({ 
        success: false, 
        message: 'S3 key is required' 
      });
    }

    console.log(`📄 Starting document summarization for: ${fileName || s3Key}`);

    // Get the file from S3
    const getObjectCommand = new GetObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET as string,
      Key: s3Key
    });

    const s3Response = await s3Client.send(getObjectCommand);
    
    if (!s3Response.Body) {
      throw new Error('File not found in S3');
    }

    // Convert stream to buffer
    const chunks: Buffer[] = [];
    for await (const chunk of s3Response.Body as any) {
      chunks.push(chunk);
    }
    const fileBuffer = Buffer.concat(chunks);

    // Extract text from the document
    const contentType = s3Response.ContentType || 'application/pdf';
    console.log(`🔍 Extracting text from ${contentType} file...`);
    
    const { extractText } = await import('../services/textExtractors');
    const extractResult = await extractText(fileBuffer, contentType, fileName);
    
    if (!extractResult.text || extractResult.text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract text from the document. The file might be corrupted or in an unsupported format.',
        error: 'Text extraction failed'
      });
    }

    console.log(`✅ Extracted ${extractResult.text.length} characters of text`);

    // Generate summary using AI service
    console.log(`🤖 Generating summary using AI...`);
    const summaryPrompt = `Please provide a comprehensive summary of the following document "${fileName || 'Document'}". 

Requirements:
- Include key points and main topics
- Highlight important details and findings
- Identify any legal implications if applicable
- Keep the summary concise but informative (2-3 paragraphs)
- Use clear, professional language

Document content:
${extractResult.text}`;

    const summaryResponse = await aiService.chat([
      { role: 'user', content: summaryPrompt }
    ], {
      maxTokens: 1000,
      temperature: 0.3
    });

    console.log(`✅ Summary generated successfully`);

    return res.json({
      success: true,
      data: {
        summary: summaryResponse.text,
        fileName: fileName || s3Key.split('/').pop() || 'Document',
        originalLength: extractResult.text.length,
        summaryLength: summaryResponse.text.length,
        model: summaryResponse.model,
        usage: summaryResponse.usage
      }
    });
  } catch (error: any) {
    console.error('Document summarization error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to summarize document', 
      error: error?.message 
    });
  }
});

// Check S3 fields in chunks (debug endpoint)
router.get('/debug/s3-fields', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    // Get a few chunks to check S3 fields
    const chunks = await getAllChunksForReindexing(5);
    
    const debugInfo = {
      totalChunks: chunks.length,
      chunksWithS3Url: chunks.filter(c => c.s3_url).length,
      chunksWithS3Key: chunks.filter(c => c.s3_key).length,
      sampleChunks: chunks.slice(0, 3).map(chunk => ({
        chunk_id: chunk.chunk_id,
        doc_id: chunk.doc_id,
        s3_url: chunk.s3_url,
        s3_key: chunk.s3_key,
        original_file_name: chunk.original_file_name,
        hasS3Fields: !!(chunk.s3_url && chunk.s3_key)
      }))
    };

    return res.json({
      success: true,
      data: debugInfo
    });
  } catch (error: any) {
    console.error('Debug S3 fields error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to check S3 fields', 
      error: error?.message 
    });
  }
});

// Test search functionality (debug endpoint)
router.post('/debug/test-search', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { query = "Chung" } = req.body;
    
    console.log('🔍 Testing search with query:', query);
    
    // First, check if there are any chunks at all
    const allChunks = await getAllChunksForReindexing(10);
    console.log('🔍 Total chunks in OpenSearch:', allChunks.length);
    
    if (allChunks.length === 0) {
      return res.json({
        success: true,
        data: {
          query,
          resultCount: 0,
          results: [],
          hasS3Fields: false,
          message: 'No chunks found in OpenSearch'
        }
      });
    }
    
    // Test hybrid search
    const embedding = await aiService.embed(query);
    const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
    
    const searchResults = await searchChunksHybrid(queryVector, query, {
      size: 5,
      tenantId: req.user?.tenantId
    });
    
    console.log('🔍 Test search results:', {
      resultCount: searchResults.length,
      results: searchResults.map(r => ({
        chunk_id: r.chunk_id,
        doc_id: r.doc_id,
        s3_url: r.s3_url,
        s3_key: r.s3_key,
        original_file_name: r.original_file_name,
        score: r.score,
        textPreview: r.text.substring(0, 100) + '...'
      }))
    });
    
    return res.json({
      success: true,
      data: {
        query,
        totalChunks: allChunks.length,
        resultCount: searchResults.length,
        results: searchResults,
        hasS3Fields: searchResults.some(r => r.s3_url && r.s3_key)
      }
    });
  } catch (error: any) {
    console.error('Test search error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Test search failed', 
      error: error?.message 
    });
  }
});

// Re-index chunks to add S3 URLs (admin endpoint)
router.post('/reindex-s3-urls', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('🔄 Starting S3 URL re-indexing process...');
    
    // Get all chunks
    const chunks = await getAllChunksForReindexing(1000);
    console.log(`📊 Found ${chunks.length} chunks to re-index`);
    
    let updatedCount = 0;
    let skippedCount = 0;
    
    for (const chunk of chunks) {
      try {
        // Skip if already has S3 URL
        if (chunk.s3_url && chunk.s3_key) {
          skippedCount++;
          continue;
        }
        
        // Generate S3 URL from doc_id (assuming doc_id is the S3 key)
        const s3Url = generateS3Url(chunk.doc_id);
        
        // Update the chunk with S3 URL (without requiring knn_vector)
        await updateChunkS3Url(chunk.chunk_id, s3Url, chunk.doc_id);
        
        updatedCount++;
        
      } catch (error) {
        console.error(`❌ Failed to update chunk ${chunk.chunk_id}:`, error);
      }
    }
    
    console.log(`🎉 Re-indexing completed: ${updatedCount} updated, ${skippedCount} skipped`);
    
    return res.json({
      success: true,
      message: 'S3 URL re-indexing completed',
      data: {
        totalChunks: chunks.length,
        updated: updatedCount,
        skipped: skippedCount
      }
    });
  } catch (error: any) {
    console.error('Re-indexing error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to re-index chunks', 
      error: error?.message 
    });
  }
});

export default router; 