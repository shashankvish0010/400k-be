import { Router, Request, Response } from 'express';
import multer from 'multer';
import { uploadBufferToS3, uploadStreamToS3, getS3DownloadUrl, getPresignedGetUrl, generateS3Url, s3Client, s3ObjectExists } from '../services/s3Service';
import { AppDataSource } from '../Database/config/database';
import { UploadBatch } from '../Database/models/UploadBatch';
import { UploadItem } from '../Database/models/UploadItem';
import { authenticateToken } from '../middleware/auth';
import { v4 as uuidv4 } from 'uuid';
import { enqueueIngest } from '../services/sqsService';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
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
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB limit for large files
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractUploadItemId(reference: string | undefined | null): string | null {
  if (!reference) return null;
  const match = reference.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return match ? match[0] : null;
}

function extractFileNameFromS3Key(s3Key: string | undefined | null): string | undefined {
  if (!s3Key) return undefined;
  const keyParts = s3Key.split('/');
  const fileNameFromKey = keyParts[keyParts.length - 1];
  if (!fileNameFromKey || fileNameFromKey === s3Key) return undefined;
  
  // Try to extract filename from UUID-filename pattern
  const uuidMatch = fileNameFromKey.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(.+)$/i);
  if (uuidMatch && uuidMatch[1]) {
    return uuidMatch[1];
  }
  
  // Use the key as filename if it looks like a file
  if (fileNameFromKey.includes('.')) {
    return fileNameFromKey;
  }
  
  return undefined;
}

// Public upload endpoint: single file field name "document"
router.post('/upload', upload.single('document'), async (req, res) => {
  try {
    console.log('📤 Upload request received');
    
    if (!req.file) {
      console.log('❌ No file uploaded');
      return res.status(400).json({ success: false, message: 'No file uploaded. Use field name "document".' });
    }
    
    if (!process.env.AWS_S3_BUCKET) {
      console.log('❌ S3 bucket not configured');
      return res.status(503).json({ success: false, message: 'S3 is not configured' });
    }

    console.log('📁 File details:', {
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      folderPath: req.body.folderPath,
      isFolderUpload: req.body.isFolderUpload
    });

    const file = req.file;
    const isFolderUpload = req.body.isFolderUpload === 'true';
    
    // Extract and normalize folder path
    const folderPath = req.body.folderPath || '';
    const normalizedFolderPath = folderPath && !folderPath.endsWith('/') ? folderPath + '/' : folderPath;
    const sanitizedFileName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    
    // Create object key based on upload type
    // Folders go to root, individual files go to documents/
    const objectKey = isFolderUpload 
      ? `${normalizedFolderPath}${uuidv4()}-${sanitizedFileName}`
      : `documents/${normalizedFolderPath}${uuidv4()}-${sanitizedFileName}`;

    console.log('☁️ Uploading to S3:', objectKey);
    await uploadBufferToS3(objectKey, file.buffer, file.mimetype);
    console.log('✅ S3 upload successful');

    console.log('🎉 Upload completed successfully');
    return res.status(201).json({
      success: true,
      message: 'File uploaded successfully',
      data: {
        objectKey,
        contentType: file.mimetype,
        size: file.size,
      },
    });
  } catch (error: any) {
    console.error('❌ Upload error:', error);
    return res.status(500).json({ success: false, message: 'Upload failed', error: error?.message });
  }
});

// Upload and process document for chat attachment
router.post('/upload-and-process', upload.single('document'), authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('📤 Upload and process request received');
    
    if (!req.file) {
      console.log('❌ No file uploaded');
      return res.status(400).json({ success: false, message: 'No file uploaded. Use field name "document".' });
    }
    
    if (!process.env.AWS_S3_BUCKET) {
      console.log('❌ S3 bucket not configured');
      return res.status(503).json({ success: false, message: 'S3 is not configured' });
    }

    console.log('📁 File details:', {
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size
    });

    const file = req.file;
    
    // Validate file size (100MB limit)
    if (file.size > 100 * 1024 * 1024) {
      return res.status(413).json({
        success: false,
        message: 'File is too large. Maximum size is 100MB.',
        error: 'File size exceeded',
        fileName: file.originalname
      });
    }
    
    // Validate file type - match upload page supported types
    const allowedTypes = [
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
    ];
    
    if (!allowedTypes.includes(file.mimetype)) {
      return res.status(400).json({
        success: false,
        message: 'Unsupported file format. Please upload PDF, DOC, DOCX, XLS, XLSX, ICS, TXT, CSV, TIF, TIFF, JPG, JPEG, or PNG files.',
        error: 'Invalid file type',
        fileName: file.originalname,
        receivedType: file.mimetype
      });
    }
    
    // Validate file name
    if (!file.originalname || file.originalname.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid file name.',
        error: 'Empty file name'
      });
    }
    
    const docId = uuidv4();
    const objectKey = `documents/${docId}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

    console.log('☁️ Uploading to S3:', objectKey);
    await uploadBufferToS3(objectKey, file.buffer, file.mimetype);
    console.log('✅ S3 upload successful');

    // Extract text from the document
    const contentType = file.mimetype || 'application/pdf';
    console.log(`🔍 Extracting text from ${contentType} file...`);
    
    const { extractText } = await import('../services/textExtractors');
    const extractResult = await extractText(file.buffer, contentType, file.originalname);
    
    if (!extractResult.text || extractResult.text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract text from the document. The file might be corrupted or in an unsupported format.',
        error: 'Text extraction failed'
      });
    }

    console.log(`✅ Extracted ${extractResult.text.length} characters of text`);

    // Generate embedding for the text
    console.log('🧠 Generating embedding...');
    const embedding = await aiService.embed(extractResult.text);
    const vector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;

    // Create a single chunk for the entire document
    const chunkId = uuidv4();
    const now = new Date().toISOString();
    
    // Generate S3 URL
    const s3Url = await getS3DownloadUrl(objectKey, 86400); // 24 hour expiry

    // Index the chunk
    const { indexChunk } = await import('../services/searchService');
    await indexChunk({
      chunk_id: chunkId,
      doc_id: docId,
      tenant_id: req.user?.tenantId || 'default',
      original_file_name: file.originalname,
      s3_url: s3Url,
      s3_key: objectKey,
      text: extractResult.text,
      page_start: 0,
      page_end: 0,
      page_number: 1,
      section_title: 'Document',
      clause_number: '',
      source_context: '',
      start_index: 0,
      end_index: extractResult.text.length,
      knn_vector: vector,
      model_version: 'text-embedding-3-small',
      created_at: now,
    });

    console.log('✅ Document processed and indexed successfully');

    return res.status(201).json({
      success: true,
      message: 'File uploaded and processed successfully',
      data: {
        docId,
        objectKey,
        s3Key: objectKey,
        fileName: file.originalname,
        contentType: file.mimetype,
        size: file.size,
        textLength: extractResult.text.length,
      },
    });
  } catch (error: any) {
    console.error('❌ Upload and process error:', error);
    
    // Provide more specific error messages based on the error type
    let errorMessage = 'Upload and process failed';
    let statusCode = 500;
    
    if (error.message?.includes('S3')) {
      errorMessage = 'Failed to upload file to storage. Please try again.';
      statusCode = 503;
    } else if (error.message?.includes('extract') || error.message?.includes('text')) {
      errorMessage = 'Failed to extract text from document. The file might be corrupted or in an unsupported format.';
      statusCode = 400;
    } else if (error.message?.includes('embedding') || error.message?.includes('AI')) {
      errorMessage = 'Failed to process document with AI. Please try again.';
      statusCode = 503;
    } else if (error.message?.includes('index') || error.message?.includes('OpenSearch')) {
      errorMessage = 'Failed to index document for search. Please try again.';
      statusCode = 503;
    } else if (error.message?.includes('size') || error.message?.includes('too large')) {
      errorMessage = 'File is too large. Maximum size is 100MB.';
      statusCode = 413;
    } else if (error.message?.includes('format') || error.message?.includes('type')) {
      errorMessage = 'Unsupported file format. Please upload PDF, DOC, DOCX, TXT, or CSV files.';
      statusCode = 400;
    }
    
    return res.status(statusCode).json({ 
      success: false, 
      message: errorMessage, 
      error: error?.message,
      fileName: req.file?.originalname || 'Unknown'
    });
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
router.post('/search/vector', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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

router.post('/search/text', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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

router.post('/search/hybrid', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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

router.post('/search/documents', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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

router.get('/search/document/:docId/chunks', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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

router.delete('/search/document/:docId/chunks', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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

router.get('/search/stats', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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
router.post('/download-url', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { s3Key, expiresIn = 3600, fileName } = req.body;
    
    if (!s3Key) {
      return res.status(400).json({ 
        success: false, 
        message: 'S3 key is required' 
      });
    }

    // Generate presigned download URL
    const downloadUrl = await getS3DownloadUrl(s3Key, expiresIn, fileName);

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

// Preview URL endpoint - generates URL without Content-Disposition header for in-browser viewing
router.post('/preview-url', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { s3Key, expiresIn = 3600 } = req.body;
    
    if (!s3Key) {
      return res.status(400).json({ 
        success: false, 
        message: 'S3 key is required' 
      });
    }

    // Check if file is a TIF/TIFF image - these need conversion for browser preview
    const fileExtension = s3Key.split('.').pop()?.toLowerCase() || '';
    const isTiffImage = ['tif', 'tiff'].includes(fileExtension);

    if (isTiffImage) {
      // For TIF files, convert to JPEG and return as data URL
      try {
        // Download the TIF file from S3
        const bucketName = process.env.AWS_S3_BUCKET || process.env.S3_BUCKET || 'lawfirm-docs';
        const getObjectCommand = new GetObjectCommand({
          Bucket: bucketName,
          Key: s3Key
        });
        
        const s3Response = await s3Client.send(getObjectCommand);
        if (!s3Response.Body) {
          throw new Error('Failed to download file from S3');
        }

        // Convert stream to buffer
        const chunks: Uint8Array[] = [];
        for await (const chunk of s3Response.Body as any) {
          chunks.push(chunk);
        }
        const imageBuffer = Buffer.concat(chunks);

        // Convert TIF to JPEG using sharp (preferred) or fallback to ImageMagick
        const sharp = await import('sharp').catch(() => null);
        
        let jpegBuffer: Buffer;
        if (sharp && sharp.default) {
          // Use sharp to convert buffer directly (preferred method)
          console.log('🔄 Converting TIF to JPEG using sharp for preview...');
          jpegBuffer = await sharp.default(imageBuffer)
            .jpeg({ quality: 85, mozjpeg: true })
            .toBuffer();
          console.log('✅ TIF converted to JPEG successfully');
        } else {
          // Fallback: use ImageMagick via temp file
          console.log('⚠️ Sharp not available, using ImageMagick fallback...');
          const tempInputPath = path.join(os.tmpdir(), `tif-input-${uuidv4()}.tmp`);
          const tempOutputPath = path.join(os.tmpdir(), `preview-${uuidv4()}.jpg`);
          
          await fs.writeFile(tempInputPath, imageBuffer);
          
          // Use convertImageBufferToJpeg function
          const { convertImageBufferToJpeg } = await import('../services/textExtractors');
          await convertImageBufferToJpeg(imageBuffer, tempOutputPath);
          
          // Read the converted JPEG
          jpegBuffer = await fs.readFile(tempOutputPath);
          
          // Cleanup temp files
          await fs.unlink(tempInputPath).catch(() => {});
          await fs.unlink(tempOutputPath).catch(() => {});
        }

        // Convert buffer to base64 data URL
        const base64Image = jpegBuffer.toString('base64');
        const dataUrl = `data:image/jpeg;base64,${base64Image}`;

        return res.json({
          success: true,
          data: {
            previewUrl: dataUrl,
            s3Key,
            expiresIn,
            converted: true,
            format: 'jpeg'
          }
        });
      } catch (conversionError: any) {
        console.error('TIF conversion error:', conversionError);
        // Fallback to regular presigned URL if conversion fails
        const previewUrl = await getPresignedGetUrl(s3Key, expiresIn);
        return res.json({
          success: true,
          data: {
            previewUrl,
            s3Key,
            expiresIn,
            converted: false,
            warning: 'TIF conversion failed, returning original file URL'
          }
        });
      }
    }

    // For non-TIF files, generate presigned URL normally
    const previewUrl = await getPresignedGetUrl(s3Key, expiresIn);

    return res.json({
      success: true,
      data: {
        previewUrl,
        s3Key,
        expiresIn
      }
    });
  } catch (error: any) {
    console.error('Generate preview URL error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to generate preview URL', 
      error: error?.message 
    });
  }
});

// Draft/Redraft a document based on S3 URLs and context
router.post('/draft', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { 
      s3Urls, 
      context, 
      documentType, 
      instructions, 
      outputFormat = 'markdown',
      includeReferences = true 
    } = req.body;
    
    // Allow empty S3 URLs if context contains extracted text
    if (!s3Urls || !Array.isArray(s3Urls)) {
      return res.status(400).json({ 
        success: false, 
        message: 'S3 URLs must be an array' 
      });
    }

    if (!context || !instructions) {
      return res.status(400).json({ 
        success: false, 
        message: 'Context and instructions are required' 
      });
    }

    console.log(`📝 Starting document drafting with ${s3Urls.length} source documents`);

    // Check if we have extracted text in context (from frontend text extraction)
    const hasExtractedText = context.includes('Extracted text from uploaded file:');
    
    let documentsText = '';
    
    if (hasExtractedText) {
      // Use the extracted text from context instead of processing S3 URLs
      console.log('📄 Using extracted text from context (no S3 processing needed)');
      documentsText = context; // The context already contains the extracted text
    } else if (s3Urls.length > 0) {
      // Extract text from S3 documents (legacy flow)
      const documentContents: string[] = [];
      const documentMetadata: Array<{
        s3Key: string;
        fileName: string;
        contentType: string;
        length: number;
        extractedAt: string;
      }> = [];

      for (let i = 0; i < s3Urls.length; i++) {
        const s3Key = s3Urls[i];
        try {
          console.log(`📄 Processing document ${i + 1}/${s3Urls.length}: ${s3Key}`);
          
          // Get the file from S3
          const getObjectCommand = new GetObjectCommand({
            Bucket: process.env.AWS_S3_BUCKET as string,
            Key: s3Key
          });

          const s3Response = await s3Client.send(getObjectCommand);
          
          if (!s3Response.Body) {
            console.warn(`⚠️ File not found in S3: ${s3Key}`);
            continue;
          }

          // Convert stream to buffer
          const chunks: Buffer[] = [];
          for await (const chunk of s3Response.Body as any) {
            chunks.push(chunk);
          }
          const fileBuffer = Buffer.concat(chunks);

          // Extract text from the document
          const contentType = s3Response.ContentType || 'application/pdf';
          const { extractText } = await import('../services/textExtractors');
          const extractResult = await extractText(fileBuffer, contentType, s3Key.split('/').pop());
          
          if (extractResult.text && extractResult.text.trim().length > 0) {
            documentContents.push(extractResult.text);
            documentMetadata.push({
              s3Key,
              fileName: s3Key.split('/').pop() || 'Unknown',
              contentType,
              length: extractResult.text.length,
              extractedAt: new Date().toISOString()
            });
            console.log(`✅ Extracted ${extractResult.text.length} characters from ${s3Key}`);
          } else {
            console.warn(`⚠️ Could not extract text from ${s3Key}`);
          }
        } catch (error) {
          console.error(`❌ Error processing document ${s3Key}:`, error);
          // Continue with other documents
        }
      }

      if (documentContents.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Could not extract text from any of the provided documents',
          error: 'Text extraction failed for all documents'
        });
      }

      console.log(`✅ Successfully processed ${documentContents.length} documents`);

      // Build the drafting prompt
      documentsText = documentContents
        .map((content, index) => {
          const metadata = documentMetadata[index];
          return `--- Document ${index + 1}: ${metadata.fileName} ---\n${content}\n`;
        })
        .join('\n');
    } else {
      return res.status(400).json({
        success: false,
        message: 'Either S3 URLs or extracted text in context is required',
        error: 'No source documents provided'
      });
    }

    const draftingPrompt = `You are an expert legal document drafter. Based on the provided source documents and context, create a new document according to the specifications.

CONTEXT:
${context}

INSTRUCTIONS:
${instructions}

DOCUMENT TYPE: ${documentType || 'General Document'}

SOURCE DOCUMENTS:
${documentsText}

REQUIREMENTS:
1. Create a well-structured document that addresses the specified requirements
2. Use information from the source documents as reference material
3. Maintain professional legal writing standards
4. Ensure the document is coherent and logically organized
5. ${includeReferences ? 'Include references to source documents where applicable' : 'Do not include references to source documents'}
6. Output format: ${outputFormat}

Please draft the document now:`;

    // Generate the drafted document using AI
    console.log(`🤖 Generating drafted document using AI...`);
    const draftResponse = await aiService.chat([
      { role: 'user', content: draftingPrompt }
    ], {
      maxTokens: 4000, // Use default GPT-4o-mini
      temperature: 0.3
    });

    console.log(`✅ Document drafted successfully`);

    return res.json({
      success: true,
      data: {
        draftedDocument: draftResponse.text,
        documentType: documentType || 'General Document',
        outputFormat,
        sourceDocuments: hasExtractedText ? [{
          s3Key: 'extracted-text',
          fileName: 'Uploaded Document',
          contentType: 'text/plain',
          length: documentsText.length,
          extractedAt: new Date().toISOString()
        }] : [],
        totalSourceDocuments: hasExtractedText ? 1 : 0,
        model: draftResponse.model,
        usage: draftResponse.usage,
        context,
        instructions
      }
    });
  } catch (error: any) {
    console.error('Document drafting error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to draft document', 
      error: error?.message 
    });
  }
});

// Redraft an existing document based on S3 URLs and context
router.post('/redraft', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { 
      originalDocumentS3Key,
      referenceS3Urls = [], 
      context, 
      instructions, 
      documentType, 
      outputFormat = 'markdown',
      includeReferences = true,
      preserveStructure = false
    } = req.body;
    
    // Allow empty originalDocumentS3Key if context contains extracted text
    const hasExtractedText = context.includes('Extracted text from uploaded file:');
    
    if (!originalDocumentS3Key && !hasExtractedText) {
      return res.status(400).json({ 
        success: false, 
        message: 'Either original document S3 key or extracted text in context is required' 
      });
    }

    if (!context || !instructions) {
      return res.status(400).json({ 
        success: false, 
        message: 'Context and instructions are required' 
      });
    }

    console.log(`📝 Starting document redrafting for: ${originalDocumentS3Key || 'extracted text'}`);

    // Extract text from the original document or use extracted text from context
    let originalDocumentText = '';
    let originalDocumentMetadata: {
      s3Key: string;
      fileName: string;
      contentType: string;
      length: number;
      extractedAt: string;
    } = {
      s3Key: '',
      fileName: '',
      contentType: '',
      length: 0,
      extractedAt: ''
    };

    if (hasExtractedText) {
      // Use extracted text from context
      console.log('📄 Using extracted text from context for original document');
      originalDocumentText = context; // The context already contains the extracted text
      originalDocumentMetadata = {
        s3Key: 'extracted-text',
        fileName: 'Uploaded Document',
        contentType: 'text/plain',
        length: context.length,
        extractedAt: new Date().toISOString()
      };
    } else if (originalDocumentS3Key) {
      // Extract text from S3 document (legacy flow)
      try {
      const getObjectCommand = new GetObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET as string,
        Key: originalDocumentS3Key
      });

      const s3Response = await s3Client.send(getObjectCommand);
      
      if (!s3Response.Body) {
        throw new Error('Original document not found in S3');
      }

      // Convert stream to buffer
      const chunks: Buffer[] = [];
      for await (const chunk of s3Response.Body as any) {
        chunks.push(chunk);
      }
      const fileBuffer = Buffer.concat(chunks);

      // Extract text from the original document
      const contentType = s3Response.ContentType || 'application/pdf';
      const { extractText } = await import('../services/textExtractors');
      const extractResult = await extractText(fileBuffer, contentType, originalDocumentS3Key.split('/').pop());
      
      if (!extractResult.text || extractResult.text.trim().length === 0) {
        throw new Error('Could not extract text from original document');
      }

      originalDocumentText = extractResult.text;
      originalDocumentMetadata = {
        s3Key: originalDocumentS3Key,
        fileName: originalDocumentS3Key.split('/').pop() || 'Unknown',
        contentType,
        length: extractResult.text.length,
        extractedAt: new Date().toISOString()
      };

      console.log(`✅ Extracted ${extractResult.text.length} characters from original document`);
      } catch (error: any) {
        console.error('Error processing original document:', error);
        return res.status(400).json({
          success: false,
          message: 'Could not extract text from the original document',
          error: error?.message
        });
      }
    }

    // Extract text from reference documents (if provided)
    const referenceContents: string[] = [];
    const referenceMetadata: Array<{
      s3Key: string;
      fileName: string;
      contentType: string;
      length: number;
      extractedAt: string;
    }> = [];

    for (let i = 0; i < referenceS3Urls.length; i++) {
      const s3Key = referenceS3Urls[i];
      try {
        console.log(`📄 Processing reference document ${i + 1}/${referenceS3Urls.length}: ${s3Key}`);
        
        const getObjectCommand = new GetObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET as string,
          Key: s3Key
        });

        const s3Response = await s3Client.send(getObjectCommand);
        
        if (!s3Response.Body) {
          console.warn(`⚠️ Reference document not found in S3: ${s3Key}`);
          continue;
        }

        // Convert stream to buffer
        const chunks: Buffer[] = [];
        for await (const chunk of s3Response.Body as any) {
          chunks.push(chunk);
        }
        const fileBuffer = Buffer.concat(chunks);

        // Extract text from the reference document
        const contentType = s3Response.ContentType || 'application/pdf';
        const { extractText } = await import('../services/textExtractors');
        const extractResult = await extractText(fileBuffer, contentType, s3Key.split('/').pop());
        
        if (extractResult.text && extractResult.text.trim().length > 0) {
          referenceContents.push(extractResult.text);
          referenceMetadata.push({
            s3Key,
            fileName: s3Key.split('/').pop() || 'Unknown',
            contentType,
            length: extractResult.text.length,
            extractedAt: new Date().toISOString()
          });
          console.log(`✅ Extracted ${extractResult.text.length} characters from reference document`);
        }
      } catch (error) {
        console.error(`❌ Error processing reference document ${s3Key}:`, error);
        // Continue with other documents
      }
    }

    // Build the redrafting prompt
    const referenceDocumentsText = referenceContents
      .map((content, index) => {
        const metadata = referenceMetadata[index];
        return `--- Reference Document ${index + 1}: ${metadata.fileName} ---\n${content}\n`;
      })
      .join('\n');

    const redraftingPrompt = `You are an expert legal document redrafter. Based on the original document and the provided context, redraft the document according to the specifications.

CONTEXT:
${context}

INSTRUCTIONS:
${instructions}

DOCUMENT TYPE: ${documentType || 'General Document'}

ORIGINAL DOCUMENT:
--- ${originalDocumentMetadata.fileName} ---
${originalDocumentText}

${referenceContents.length > 0 ? `REFERENCE DOCUMENTS:
${referenceDocumentsText}` : ''}

REQUIREMENTS:
1. ${preserveStructure ? 'Maintain the original document structure and format' : 'Create a well-structured document that addresses the specified requirements'}
2. Use information from the reference documents as additional context
3. Maintain professional legal writing standards
4. Ensure the document is coherent and logically organized
5. ${includeReferences ? 'Include references to source documents where applicable' : 'Do not include references to source documents'}
6. Output format: ${outputFormat}
7. Clearly indicate what changes were made from the original document

Please redraft the document now:`;

    // Generate the redrafted document using AI
    console.log(`🤖 Generating redrafted document using AI...`);
    const redraftResponse = await aiService.chat([
      { role: 'user', content: redraftingPrompt }
    ], {
      maxTokens: 4000, // Use default GPT-4o-mini
      temperature: 0.3
    });

    console.log(`✅ Document redrafted successfully`);

    return res.json({
      success: true,
      data: {
        redraftedDocument: redraftResponse.text,
        originalDocument: originalDocumentMetadata,
        referenceDocuments: referenceMetadata,
        documentType: documentType || 'General Document',
        outputFormat,
        totalReferenceDocuments: referenceContents.length,
        model: redraftResponse.model,
        usage: redraftResponse.usage,
        context,
        instructions,
        preserveStructure
      }
    });
  } catch (error: any) {
    console.error('Document redrafting error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to redraft document', 
      error: error?.message 
    });
  }
});

// Upload and start document summarization (dedicated endpoint for summarizer)
router.post('/summarize-file', upload.single('document'), authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('📄 Document summarization request received');
    
    const file = req.file;
    if (!file) {
      return res.status(400).json({ 
        success: false, 
        message: 'No file provided' 
      });
    }

    console.log('📁 File details:', {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size
    });

    const userId = (req.user as any)?.id;
    if (!userId) {
      return res.status(401).json({ 
        success: false, 
        message: 'User not authenticated' 
      });
    }

    // Create a temporary upload item in the database
    const { UploadItem } = await import('../Database/models/UploadItem');
    const { UploadBatch } = await import('../Database/models/UploadBatch');
    const uploadItemRepository = AppDataSource.getRepository(UploadItem);
    const uploadBatchRepository = AppDataSource.getRepository(UploadBatch);

    // Create a batch for this summarization
    const batch = uploadBatchRepository.create({
      createdByUserId: userId,
      status: 'processing',
      totalItems: 1,
      processedItems: 0,
      failedItems: 0
    });
    await uploadBatchRepository.save(batch);

    // Create upload item
    const uploadItem = uploadItemRepository.create({
      batch: batch,
      originalFileName: file.originalname,
      objectKey: `summaries/${userId}/${Date.now()}-${file.originalname}`,
      contentType: file.mimetype,
      contentLength: file.size.toString(),
      status: 'uploaded',
      summaryStatus: 'processing',
      summaryUpdatedAt: new Date()
    });
    await uploadItemRepository.save(uploadItem);

    console.log(`✅ Upload item created with ID: ${uploadItem.id}`);

    // Import the summary service
    const { SummaryService } = await import('../services/summaryService');
    
    // Start the summarization process asynchronously (don't await)
    SummaryService.processDocumentFromBuffer(uploadItem.id, file.buffer, file.mimetype, file.originalname)
      .catch((error) => {
        console.error('Background summarization error:', error);
      });

    return res.json({
      success: true,
      message: 'Document received. Summarization started.',
      data: {
        uploadItemId: uploadItem.id,
        fileName: file.originalname,
        status: 'processing'
      }
    });
  } catch (error: any) {
    console.error('Document summarization error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to start document summarization', 
      error: error?.message 
    });
  }
});

// Extract text from uploaded document (Step 1 of two-step summarization)
router.post('/extract-text', upload.single('document'), authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('📄 Text extraction request received');
    
    const file = req.file;
    
    if (!file) {
      return res.status(400).json({ 
        success: false, 
        message: 'No file uploaded' 
      });
    }
    
    // File size limit: 10MB
    const MAX_FILE_SIZE = 10 * 1024 * 1024;
    if (file.size > MAX_FILE_SIZE) {
      return res.status(400).json({
        success: false,
        message: `File size must be less than ${MAX_FILE_SIZE / (1024 * 1024)}MB`
      });
    }

    console.log(`📄 Starting text extraction for: ${file.originalname}`);

    // Extract text from the document
    const contentType = file.mimetype || 'application/pdf';
    console.log(`🔍 Extracting text from ${contentType} file...`);
    
    const { extractText } = await import('../services/textExtractors');
    const extractResult = await extractText(file.buffer, contentType, file.originalname);
    
    if (!extractResult.text || extractResult.text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract text from the document. The file might be corrupted or in an unsupported format.',
        error: 'Text extraction failed'
      });
    }

    // Check if the extracted text is just an error message
    if (extractResult.text.includes('Unable to extract text from this PDF') || 
        extractResult.text.includes('Document too large for OCR processing')) {
      return res.status(400).json({
        success: false,
        message: extractResult.text,
        error: 'Text extraction limitation'
      });
    }

    console.log(`✅ Text extraction successful (${extractResult.text.length} characters)`);

    return res.json({
      success: true,
      data: {
        text: extractResult.text,
        fileName: file.originalname,
        textLength: extractResult.text.length,
        wordCount: extractResult.text.trim().split(/\s+/).filter(word => word.length > 0).length,
        extractionMethod: extractResult.extractionMethod,
        pageCount: extractResult.pageCount || 0
      }
    });
  } catch (error: any) {
    console.error('Text extraction error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to extract text from document', 
      error: error?.message 
    });
  }
});

// Summarize text directly (Step 2 of two-step summarization)
router.post('/summarize-text', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { text, fileName } = req.body;
    
    if (!text || text.trim().length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Text content is required' 
      });
    }

    console.log(`📄 Starting text summarization for: ${fileName || 'Document'}`);

    // Check text length limits
    const MAX_TEXT_LENGTH = 200000;
    if (text.length > MAX_TEXT_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Text is too long (${text.length} characters). Maximum allowed is ${MAX_TEXT_LENGTH} characters.`,
        error: 'Text too long'
      });
    }

    // Generate summary using AI service
    console.log(`🤖 Generating summary using AI...`);
    
    const CHUNK_SIZE = 8000;
    const OVERLAP = 200;
    let summary: string;

    if (text.length <= CHUNK_SIZE) {
      // Small text - summarize directly
      console.log(`📝 Document is small (${text.length} chars), summarizing directly...`);
      
      const summaryPrompt = `Please provide a comprehensive summary of the following document "${fileName || 'Document'}".

Requirements:
- Include key points and main topics
- Highlight important details and findings
- Identify any legal implications if applicable
- Keep the summary concise but informative (2-3 paragraphs)
- Use clear, professional language

Document content:
${text}`;

      const summaryResponse = await aiService.chat([
        { role: 'user', content: summaryPrompt }
      ], {
        maxTokens: 1000,
        temperature: 0.3
      });

      summary = summaryResponse.text;
    } else {
      // Large text - chunk and summarize
      console.log(`📦 Document is large (${text.length} chars), chunking for processing...`);
      
      const chunks = [];
      for (let i = 0; i < text.length; i += CHUNK_SIZE - OVERLAP) {
        const chunk = text.slice(i, i + CHUNK_SIZE);
        chunks.push(chunk);
      }
      
      console.log(`📊 Chunking details:`, {
        textLength: text.length,
        chunkSize: CHUNK_SIZE,
        overlap: OVERLAP,
        stepSize: CHUNK_SIZE - OVERLAP,
        calculatedChunks: Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)),
        actualChunks: chunks.length,
        chunkSizes: chunks.map(c => c.length)
      });
      
      // Summarize each chunk
      const chunkSummaries = [];
      for (let i = 0; i < chunks.length; i++) {
        console.log(`🔄 Processing chunk ${i + 1}/${chunks.length}...`);
        
        const chunkPrompt = `Please provide a concise summary of this section of a document:

Requirements:
- Focus on key points and important details
- Keep it brief (1-2 paragraphs)
- Maintain professional tone

Document section:
${chunks[i]}`;

        const chunkResponse = await aiService.chat([
          { role: 'user', content: chunkPrompt }
        ], {
          maxTokens: 500,
          temperature: 0.3
        });

        chunkSummaries.push(chunkResponse.text);
      }
      
      // Combine chunk summaries into final summary
      console.log(`🔗 Combining ${chunkSummaries.length} chunk summaries...`);
      const combinedPrompt = `Please create a comprehensive summary by combining these section summaries of a document:

Requirements:
- Create a cohesive, well-structured summary
- Include all key points from each section
- Remove redundancy and overlap
- Maintain 2-3 paragraphs maximum
- Use clear, professional language

Section summaries:
${chunkSummaries.map((summary, index) => `Section ${index + 1}:\n${summary}`).join('\n\n')}`;

      const combinedResponse = await aiService.chat([
        { role: 'user', content: combinedPrompt }
      ], {
        maxTokens: 1000,
        temperature: 0.3
      });

      summary = combinedResponse.text;
    }

    console.log(`✅ Summary generated successfully (${summary.length} characters)`);

    return res.json({
      success: true,
      data: {
        summary,
        fileName: fileName || 'Document',
        originalLength: text.length,
        summaryLength: summary.length,
        chunksProcessed: text.length > CHUNK_SIZE ? Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)) : 1
      }
    });
  } catch (error: any) {
    console.error('Text summarization error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to summarize text', 
      error: error?.message 
    });
  }
});

// Summarize uploaded document directly (without S3 storage) - DEPRECATED: Use two-step process instead
router.post('/summarize-upload', upload.single('document'), authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('📄 Summarize upload request received');
    console.log('📁 Request body keys:', Object.keys(req.body || {}));
    console.log('📁 Request file:', req.file ? 'Present' : 'Not present');
    console.log('📁 Request headers:', req.headers['content-type']);
    console.log('📁 Multer error:', (req as any).multerError);
    
    const file = req.file;
    
    if (!file) {
      console.log('❌ No file uploaded');
      return res.status(400).json({ 
        success: false, 
        message: 'No file uploaded' 
      });
    }
    
    console.log('📁 File details:', {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size
    });

    // File size limit: 10MB
    const MAX_FILE_SIZE = 10 * 1024 * 1024;
    if (file.size > MAX_FILE_SIZE) {
      return res.status(400).json({
        success: false,
        message: `File size must be less than ${MAX_FILE_SIZE / (1024 * 1024)}MB`
      });
    }

    console.log(`📄 Starting direct document summarization for: ${file.originalname}`);

    // Extract text from the document
    const contentType = file.mimetype || 'application/pdf';
    console.log(`🔍 Extracting text from ${contentType} file...`);
    
    const { extractText } = await import('../services/textExtractors');
    const extractResult = await extractText(file.buffer, contentType, file.originalname);
    
    if (!extractResult.text || extractResult.text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract text from the document. The file might be corrupted or in an unsupported format.',
        error: 'Text extraction failed'
      });
    }

    // Check if the extracted text is just an error message
    if (extractResult.text.includes('Unable to extract text from this PDF') || 
        extractResult.text.includes('Document too large for OCR processing')) {
      return res.status(400).json({
        success: false,
        message: extractResult.text,
        error: 'Text extraction limitation'
      });
    }

    console.log(`✅ Extracted ${extractResult.text.length} characters of text`);

    // For large documents, chunk and summarize progressively
    const text = extractResult.text;
    const CHUNK_SIZE = 4000; // Characters per chunk
    const OVERLAP = 200; // Overlap between chunks
    
    let summary = '';
    
    if (text.length <= CHUNK_SIZE) {
      // Small document - summarize directly
      console.log(`🤖 Generating summary for small document...`);
      const summaryPrompt = `Please provide a comprehensive summary of the following document:

Requirements:
- Include key points and main topics
- Highlight important details and findings
- Identify any legal implications if applicable
- Keep the summary concise but informative (2-3 paragraphs)
- Use clear, professional language

Document content:
${text}`;

      const summaryResponse = await aiService.chat([
        { role: 'user', content: summaryPrompt }
      ], {
        maxTokens: 1000,
        temperature: 0.3
      });

      summary = summaryResponse.text;
    } else {
      // Large document - chunk and summarize
      console.log(`📦 Document is large (${text.length} chars), chunking for processing...`);
      
      const chunks = [];
      for (let i = 0; i < text.length; i += CHUNK_SIZE - OVERLAP) {
        const chunk = text.slice(i, i + CHUNK_SIZE);
        chunks.push(chunk);
      }
      
      console.log(`📊 Chunking details:`, {
        textLength: text.length,
        chunkSize: CHUNK_SIZE,
        overlap: OVERLAP,
        stepSize: CHUNK_SIZE - OVERLAP,
        calculatedChunks: Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)),
        actualChunks: chunks.length,
        chunkSizes: chunks.map(c => c.length)
      });
      
      // Summarize each chunk
      const chunkSummaries = [];
      for (let i = 0; i < chunks.length; i++) {
        console.log(`🔄 Processing chunk ${i + 1}/${chunks.length}...`);
        
        const chunkPrompt = `Please provide a concise summary of this section of a document:

Requirements:
- Focus on key points and important details
- Keep it brief (1-2 paragraphs)
- Maintain professional tone

Document section:
${chunks[i]}`;

        const chunkResponse = await aiService.chat([
          { role: 'user', content: chunkPrompt }
        ], {
          maxTokens: 500,
          temperature: 0.3
        });

        chunkSummaries.push(chunkResponse.text);
      }
      
      // Combine chunk summaries into final summary
      console.log(`🔗 Combining ${chunkSummaries.length} chunk summaries...`);
      const combinedPrompt = `Please create a comprehensive summary by combining these section summaries of a document:

Requirements:
- Create a cohesive, well-structured summary
- Include all key points from each section
- Remove redundancy and overlap
- Maintain 2-3 paragraphs maximum
- Use clear, professional language

Section summaries:
${chunkSummaries.map((summary, index) => `Section ${index + 1}:\n${summary}`).join('\n\n')}`;

      const combinedResponse = await aiService.chat([
        { role: 'user', content: combinedPrompt }
      ], {
        maxTokens: 1000,
        temperature: 0.3
      });

      summary = combinedResponse.text;
    }

    console.log(`✅ Summary generated successfully (${summary.length} characters)`);

    return res.json({
      success: true,
      data: {
        summary,
        fileName: file.originalname,
        originalLength: text.length,
        summaryLength: summary.length,
        chunksProcessed: text.length > CHUNK_SIZE ? Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)) : 1
      }
    });
  } catch (error: any) {
    console.error('Direct document summarization error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to summarize document', 
      error: error?.message 
    });
  }
});

// Get summary status for a specific upload item
router.get('/summary/:uploadItemId', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { uploadItemId } = req.params;
    
    if (!uploadItemId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Upload item ID is required' 
      });
    }

    // Import the summary service
    const { SummaryService } = await import('../services/summaryService');
    
    const summaryData = await SummaryService.getSummary(uploadItemId);
    
    if (!summaryData) {
      return res.status(404).json({
        success: false,
        message: 'Upload item not found'
      });
    }

    return res.json({
      success: true,
      data: summaryData
    });
  } catch (error: any) {
    console.error('Get summary error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get summary', 
      error: error?.message 
    });
  }
});

// Get all summaries for the current user
router.get('/summaries', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const userId = (req.user as any)?.id;
    
    if (!userId) {
      return res.status(401).json({ 
        success: false, 
        message: 'User not authenticated' 
      });
    }

    // Import the summary service
    const { SummaryService } = await import('../services/summaryService');
    
    const summaries = await SummaryService.getUserSummaries(userId);

    return res.json({
      success: true,
      data: summaries
    });
  } catch (error: any) {
    console.error('Get summaries error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get summaries', 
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

// Re-index chunks to fix missing original_file_name (admin endpoint)
router.post('/reindex-filenames', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('🔄 Starting filename re-indexing process...');
    
    // Get all chunks
    const chunks = await getAllChunksForReindexing(10000);
    console.log(`📊 Found ${chunks.length} chunks to check`);
    
    let updatedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    
    const uploadItemRepo = AppDataSource.getRepository(UploadItem);
    
    for (const chunk of chunks) {
      try {
        // Skip if already has filename
        if (chunk.original_file_name) {
          skippedCount++;
          continue;
        }
        
        let originalFileName: string | undefined;
        
        // Try to get from UploadItem by doc_id (if it's a UUID)
        if (chunk.doc_id && UUID_REGEX.test(chunk.doc_id)) {
          const item = await uploadItemRepo.findOne({ where: { id: chunk.doc_id } });
          if (item) {
            originalFileName = item.originalFileName;
          }
        }
        
        // Try to get from UploadItem by s3_key
        if (!originalFileName && chunk.s3_key) {
          const item = await uploadItemRepo.findOne({ where: { objectKey: chunk.s3_key } });
          if (item) {
            originalFileName = item.originalFileName;
          }
        }
        
        // Fallback: extract from s3_key
        if (!originalFileName && chunk.s3_key) {
          originalFileName = extractFileNameFromS3Key(chunk.s3_key);
        }
        
        // Fallback: extract from doc_id if it looks like a path
        if (!originalFileName && chunk.doc_id && chunk.doc_id.includes('/')) {
          originalFileName = extractFileNameFromS3Key(chunk.doc_id);
        }
        
        if (originalFileName && chunk.s3_key) {
          const s3Url = chunk.s3_url || generateS3Url(chunk.s3_key);
          await updateChunkS3Url(chunk.chunk_id, s3Url, chunk.s3_key, originalFileName);
          updatedCount++;
          console.log(`✅ Updated chunk ${chunk.chunk_id} with filename: ${originalFileName}`);
        } else {
          skippedCount++;
          console.log(`⚠️ Could not determine filename for chunk ${chunk.chunk_id}`);
        }
        
      } catch (error) {
        errorCount++;
        console.error(`❌ Failed to update chunk ${chunk.chunk_id}:`, error);
      }
    }
    
    console.log(`🎉 Filename re-indexing completed: ${updatedCount} updated, ${skippedCount} skipped, ${errorCount} errors`);
    
    return res.json({
      success: true,
      message: 'Filename re-indexing completed',
      data: {
        totalChunks: chunks.length,
        updated: updatedCount,
        skipped: skippedCount,
        errors: errorCount
      }
    });
  } catch (error: any) {
    console.error('Filename re-indexing error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to re-index filenames', 
      error: error?.message 
    });
  }
});

// Generate download URL for a document
router.post('/download-url', authenticateToken, async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { s3Key, fileName, docId, expiresIn = 3600 } = req.body;

    if (!s3Key && !docId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Either s3Key or docId is required to generate a download link' 
      });
    }

    console.log('🔍 Download URL request:', { s3Key, fileName, docId });

    const uploadItemRepo = AppDataSource.getRepository(UploadItem);

    const ensureKeyExists = async (candidate?: string | null): Promise<string | undefined> => {
      if (!candidate) return undefined;
      try {
        const exists = await s3ObjectExists(candidate);
        if (exists) {
          console.log(`✅ S3 key exists: ${candidate}`);
          return candidate;
        } else {
          console.log(`❌ S3 key does not exist: ${candidate}`);
          return undefined;
        }
      } catch (error) {
        console.error(`⚠️ Error checking S3 key ${candidate}:`, error);
        return undefined;
      }
    };

    let resolvedKey: string | undefined;
    let resolvedFileName: string | undefined = fileName;

    // Step 1: Check if provided s3Key exists
    if (s3Key) {
      resolvedKey = await ensureKeyExists(s3Key);
      if (resolvedKey) {
        console.log(`✅ Using provided s3Key: ${resolvedKey}`);
      }
    }

    // Step 2: Check if docId is a path and exists
    if (!resolvedKey && docId && docId.includes('/')) {
      resolvedKey = await ensureKeyExists(docId);
      if (resolvedKey) {
        console.log(`✅ Using docId as path: ${resolvedKey}`);
      }
    }

    // Step 3: Extract UUIDs from s3Key and docId
    const candidateIds = new Set<string>();
    if (docId) {
      if (UUID_REGEX.test(docId)) {
        candidateIds.add(docId);
      }
      const extracted = extractUploadItemId(docId);
      if (extracted) {
        candidateIds.add(extracted);
      }
    }
    if (s3Key) {
      const extracted = extractUploadItemId(s3Key);
      if (extracted) {
        candidateIds.add(extracted);
      }
    }

    console.log(`🔍 Candidate UUIDs to check:`, Array.from(candidateIds));

    // Step 4: Look up UploadItem records by UUID and check their objectKeys
    if (!resolvedKey && candidateIds.size > 0) {
      for (const id of candidateIds) {
        if (!UUID_REGEX.test(id)) continue;
        
        try {
          const uploadItem = await uploadItemRepo.findOne({ where: { id } });
          if (uploadItem) {
            console.log(`📄 Found UploadItem for UUID ${id}, objectKey: ${uploadItem.objectKey}`);
            
            // Check if the UploadItem's objectKey exists
            resolvedKey = await ensureKeyExists(uploadItem.objectKey);
            if (resolvedKey) {
              resolvedFileName = resolvedFileName || uploadItem.fileName || uploadItem.originalFileName || extractFileNameFromS3Key(uploadItem.objectKey);
              console.log(`✅ Using UploadItem objectKey: ${resolvedKey}, filename: ${resolvedFileName}`);
              break;
            } else {
              console.log(`⚠️ UploadItem objectKey does not exist: ${uploadItem.objectKey}`);
            }
          }
        } catch (error) {
          console.error(`⚠️ Error looking up UploadItem ${id}:`, error);
        }
      }
    }

    // Step 5: Search UploadItem by objectKey (if s3Key was provided but doesn't exist)
    if (!resolvedKey && s3Key) {
      try {
        const uploadItem = await uploadItemRepo.findOne({ where: { objectKey: s3Key } });
        if (uploadItem) {
          console.log(`📄 Found UploadItem by objectKey: ${s3Key}`);
          // Try the UploadItem's ID as a potential objectKey
          const altKey = `documents/${uploadItem.id}-${uploadItem.originalFileName}`;
          resolvedKey = await ensureKeyExists(altKey);
          if (!resolvedKey && uploadItem.objectKey !== s3Key) {
            resolvedKey = await ensureKeyExists(uploadItem.objectKey);
          }
          if (resolvedKey) {
            resolvedFileName = resolvedFileName || uploadItem.fileName || uploadItem.originalFileName || extractFileNameFromS3Key(resolvedKey);
            console.log(`✅ Using UploadItem's current objectKey: ${resolvedKey}`);
          }
        }
      } catch (error) {
        console.error(`⚠️ Error searching UploadItem by objectKey:`, error);
      }
    }

    // Step 6: Final check - if docId is not a UUID, try it as a path
    if (!resolvedKey && docId && !UUID_REGEX.test(docId) && docId.includes('/')) {
      resolvedKey = await ensureKeyExists(docId);
      if (resolvedKey) {
        console.log(`✅ Using docId as final path check: ${resolvedKey}`);
      }
    }

    // Step 7: If still no key found, try to extract filename from s3Key and use it
    if (!resolvedKey && s3Key) {
      const extractedFileName = extractFileNameFromS3Key(s3Key);
      if (extractedFileName && !resolvedFileName) {
        resolvedFileName = extractedFileName;
        console.log(`📝 Extracted filename from s3Key: ${extractedFileName}`);
      }
    }

    if (!resolvedKey) {
      console.error(`❌ Could not find file for download:`, { s3Key, docId, candidateIds: Array.from(candidateIds) });
      return res.status(404).json({
        success: false,
        message: 'The requested document is no longer available in storage. It may have been moved or deleted.'
      });
    }

    // Final verification before generating URL
    const finalExists = await s3ObjectExists(resolvedKey);
    if (!finalExists) {
      console.error(`❌ Final key check failed: ${resolvedKey} does not exist in S3`);
      return res.status(404).json({
        success: false,
        message: 'The requested document is no longer available in storage. It may have been moved or deleted.'
      });
    }

    const downloadUrl = await getS3DownloadUrl(resolvedKey, expiresIn, resolvedFileName);
    console.log(`✅ Generated download URL for: ${resolvedKey}, filename: ${resolvedFileName || 'not provided'}`);

    return res.json({
      success: true,
      message: 'Download URL generated successfully',
      data: { downloadUrl, s3Key: resolvedKey, fileName: resolvedFileName }
    });
  } catch (error: any) {
    console.error('Error generating download URL:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to generate download URL',
      error: error?.message 
    });
  }
});

export default router; 