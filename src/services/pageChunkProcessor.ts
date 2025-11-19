// services/pageChunkProcessor.ts - Process individual page chunks in parallel
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import { splitPdfIntoChunks } from '../utils/qpdf';
import { ocrPdfBuffer } from '../utils/ocrmypdf';
import { chunkWithLegalStructure } from './chunkService';
import aiService from './aiService';
import { indexChunk } from './searchService';
import { getS3DownloadUrl } from './s3Service';
import { updateChunkProgress } from './documentSplitterService';
import { v4 as uuidv4 } from 'uuid';
import { optimizeMemory, checkMemoryThreshold, logMemoryUsage } from '../utils/memoryUtils';
import { extractEntitiesFromText } from './entityExtractionService';
import { isCorruptedPdfError } from '../utils/pdfErrorHandler';

const BUCKET = process.env.AWS_S3_BUCKET as string;

export interface PageChunkOptions {
  bucket?: string;
  key: string;
  jobId: string;
  chunkIndex: number;
  startPage: number;
  endPage: number;
  itemId?: string;
  tenantId?: string;
  userId?: string;
  requiresOCR?: boolean;
  ocrJobs?: string;
  contentType?: string;
}

export interface ChunkResult {
  success: boolean;
  chunkIndex: number;
  textLength: number;
  chunksIndexed: number;
  error?: string;
}

/**
 * Download a file from S3 to temporary location
 */
async function downloadFromS3ToFile(bucket: string, key: string, outputPath: string): Promise<void> {
  console.log(`⬇️ Downloading from S3: s3://${bucket}/${key}`);
  
  const getRes = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bodyStream: any = getRes.Body;
  
  const writeStream = await fs.open(outputPath, 'w');
  
  return new Promise((resolve, reject) => {
    bodyStream.on('data', async (chunk: Buffer) => {
      try {
        await writeStream.write(chunk);
      } catch (error) {
        reject(error);
      }
    });
    
    bodyStream.on('error', (error: any) => {
      writeStream.close();
      reject(error);
    });
    
    bodyStream.on('end', async () => {
      await writeStream.close();
      console.log(`✅ Downloaded to: ${outputPath}`);
      resolve();
    });
  });
}

/**
 * Process a single page chunk from a PDF document
 * This is designed to run in parallel across multiple workers
 */
export async function processPageChunk(options: PageChunkOptions): Promise<ChunkResult> {
  const {
    bucket = BUCKET,
    key,
    jobId,
    chunkIndex,
    startPage,
    endPage,
    itemId,
    tenantId,
    userId,
    requiresOCR = false,
    ocrJobs = '1',
    contentType = 'application/pdf'
  } = options;
  
  console.log(`🔧 Processing page chunk ${chunkIndex}: pages ${startPage}-${endPage}`, {
    jobId,
    key,
    requiresOCR
  });
  
  // Check memory before starting to prevent OOM
  logMemoryUsage(`before chunk ${chunkIndex}`);
  const memUsage = process.memoryUsage();
  const rssMB = Math.round(memUsage.rss / 1024 / 1024);
  
  if (rssMB > 800) { // 80% of 1GB dyno limit
    console.warn(`⚠️ Memory too high (${rssMB}MB), deferring chunk ${chunkIndex} to prevent OOM`);
    await updateChunkProgress(jobId, chunkIndex, 'failed', 0, 'Memory threshold exceeded');
    return {
      success: false,
      chunkIndex,
      textLength: 0,
      chunksIndexed: 0,
      error: 'Memory threshold exceeded - chunk deferred'
    };
  }
  
  // Update chunk status to processing
  await updateChunkProgress(jobId, chunkIndex, 'processing');
  
  let tempDir: string | null = null;
  let fullPdfPath: string | null = null;
  
  try {
    // Step 1: Download full PDF to temp directory (cross-platform)
    tempDir = path.join(os.tmpdir(), `chunk-${jobId}-${chunkIndex}`);
    await fs.mkdir(tempDir, { recursive: true });
    
    fullPdfPath = path.join(tempDir, 'full.pdf');
    await downloadFromS3ToFile(bucket, key, fullPdfPath);
    
    // Check file size
    const stats = await fs.stat(fullPdfPath);
    const fileSizeMB = Math.round(stats.size / 1024 / 1024);
    console.log(`📄 Downloaded PDF: ${fileSizeMB}MB for chunk ${chunkIndex}`);
    
    if (fileSizeMB > 800) {
      console.warn(`⚠️ File exceeds 800MB limit (${fileSizeMB}MB), skipping chunk processing`);
      await updateChunkProgress(jobId, chunkIndex, 'failed', 0, `File size (${fileSizeMB}MB) exceeds 800MB processing limit`);
      return {
        success: false,
        chunkIndex,
        textLength: 0,
        chunksIndexed: 0,
        error: `File size (${fileSizeMB}MB) exceeds 800MB processing limit`
      };
    }
    
    if (fileSizeMB > 50) {
      console.warn(`⚠️ Large PDF (${fileSizeMB}MB) - using aggressive memory management`);
    }
    
    logMemoryUsage(`after downloading PDF for chunk ${chunkIndex}`);
    
    // Step 2: Extract only the pages we need
    console.log(`✂️ Extracting pages ${startPage}-${endPage} from PDF...`);
    const chunkOutputDir = path.join(tempDir, 'chunks');
    await fs.mkdir(chunkOutputDir, { recursive: true });
    
    const chunkPdfPath = path.join(tempDir, `chunk-${chunkIndex}.pdf`);
    const isSinglePage = startPage === endPage;
    
    try {
      // Try using qpdf first (fastest, most reliable)
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    
    await run('qpdf', [
      fullPdfPath,
      chunkPdfPath,
      '--pages',
      fullPdfPath,
      `${startPage}-${endPage}`,
      '--'
    ]);
    
      console.log(`✅ Extracted pages ${startPage}-${endPage} to chunk PDF using qpdf`);
      
      // Delete full PDF immediately to free up space
      await fs.unlink(fullPdfPath);
      fullPdfPath = null;
      
      // Force garbage collection after deleting large file
      optimizeMemory();
      
    } catch (qpdfError: any) {
      // qpdf not available or failed - use fallback
      const qpdfErrorMsg = qpdfError?.message || String(qpdfError);
      console.warn(`⚠️ qpdf not available (${qpdfErrorMsg.substring(0, 200)}), using fallback method...`);
      
      if (isSinglePage) {
        // For single-page chunks, just use the full PDF directly
        console.log(`📄 Single page chunk, using full PDF directly`);
        if (fullPdfPath) {
          await fs.copyFile(fullPdfPath, chunkPdfPath);
          await fs.unlink(fullPdfPath);
          fullPdfPath = null;
        }
      } else {
        // For multi-page chunks, use pdf-lib as fallback
        if (!fullPdfPath) {
          throw new Error('fullPdfPath is null, cannot extract pages');
        }
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { PDFDocument } = require('pdf-lib');
          
          const fullPdfBytes = await fs.readFile(fullPdfPath);
          const fullPdfDoc = await PDFDocument.load(fullPdfBytes);
          const chunkPdfDoc = await PDFDocument.create();
          
          // Copy pages (qpdf uses 1-based indexing, pdf-lib uses 0-based)
          const pagesToCopy = [];
          for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
            pagesToCopy.push(pageNum - 1); // Convert to 0-based
          }
          
          const copiedPages = await chunkPdfDoc.copyPages(fullPdfDoc, pagesToCopy);
          copiedPages.forEach((page: any) => chunkPdfDoc.addPage(page));
          
          const chunkPdfBytes = await chunkPdfDoc.save();
          await fs.writeFile(chunkPdfPath, chunkPdfBytes);
          
          console.log(`✅ Extracted pages ${startPage}-${endPage} using pdf-lib fallback`);
    
    // Delete full PDF to free up space
    await fs.unlink(fullPdfPath);
    fullPdfPath = null;
          
        } catch (pdfLibError: any) {
          // pdf-lib also failed - last resort: use full PDF and extract text from relevant pages
          const pdfLibErrorMsg = pdfLibError?.message || String(pdfLibError);
          const isCorrupted = pdfLibErrorMsg.includes('Trying to parse invalid object') ||
                             pdfLibErrorMsg.includes('Invalid object ref') ||
                             pdfLibErrorMsg.includes('Failed to parse PDF document');
          
          if (isCorrupted) {
            console.warn(`⚠️ pdf-lib fallback failed due to corrupted PDF (${pdfLibErrorMsg.substring(0, 200)}), using full PDF with page-range text extraction`);
          } else {
            console.warn(`⚠️ pdf-lib fallback also failed (${pdfLibErrorMsg.substring(0, 200)}), using full PDF with page-range text extraction`);
          }
          
          // Use full PDF but we'll extract text only from the relevant pages
          if (fullPdfPath) {
            await fs.copyFile(fullPdfPath, chunkPdfPath);
            await fs.unlink(fullPdfPath);
            fullPdfPath = null;
          }
          
          // Note: We'll process the full PDF but extract text from the relevant page range
          // This is less efficient but works without any external dependencies
        }
      }
    }
    
    // Step 3: Smart OCR fallback - try text extraction first, then OCR if needed
    let chunkBuffer = await fs.readFile(chunkPdfPath);
    let processedPdfBuffer: Buffer = chunkBuffer;
    let text = '';
    
    logMemoryUsage(`after loading chunk PDF ${chunkIndex}`);
    
    // Step 3a: Try normal text extraction first (fast, no OCR) using pdf-parse
    console.log(`📝 Extracting text from chunk ${chunkIndex} using pdf-parse (without OCR first)...`);
    try {
      // Validate PDF buffer before parsing
      if (!chunkBuffer || chunkBuffer.length === 0) {
        throw new Error('PDF buffer is empty or null');
      }
      
      // Check if buffer starts with PDF header
      const pdfHeader = chunkBuffer.subarray(0, 4).toString();
      if (pdfHeader !== '%PDF') {
        throw new Error('Invalid PDF header - buffer may be corrupted');
      }
      
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pdfParse = require('pdf-parse');
      // Suppress pdf-parse warnings (it uses console.log and console.warn for font/format warnings)
      const originalWarn = console.warn;
      const originalLog = console.log;
      const originalError = console.error;
      console.warn = () => {};
      console.log = () => {};
      // Suppress pdf-parse internal errors that might be logged
      console.error = (message?: any, ...optionalParams: any[]) => {
        // Suppress pdf-parse worker errors and FormatError messages
        const msgStr = String(message || '');
        if (msgStr.includes('pdf.worker.js') || 
            msgStr.includes('FormatError') || 
            msgStr.includes('Bad encoding') ||
            msgStr.includes('flate stream')) {
          return;
        }
        originalError(message, ...optionalParams);
      };
      
      // Wrap in timeout to prevent hanging on corrupted PDFs
      // Note: Promise.race doesn't cancel pdf-parse, but it will timeout the operation
      let parseResolved = false;
      const parsePromise = pdfParse(chunkBuffer).then((res: any) => {
        parseResolved = true;
        return res;
      }).catch((err: any) => {
        parseResolved = true;
        // Ensure all errors are properly caught, including FormatError
        throw err;
      });
      
      const timeoutPromise = new Promise((_, reject) => 
        setTimeout(() => {
          if (!parseResolved) {
            reject(new Error('pdf-parse timeout after 30 seconds'));
          }
        }, 30000)
      );
      
      // Wrap Promise.race in additional try/catch to catch any errors that might escape
      let res: any;
      try {
        res = await Promise.race([parsePromise, timeoutPromise]);
      } catch (raceError: any) {
        // Re-throw to be caught by outer catch block
        throw raceError;
      }
      console.warn = originalWarn;
      console.log = originalLog;
      console.error = originalError;
      text = String(res?.text || '');
      console.log(`✅ pdf-parse extraction completed: ${text.length} characters`);
      
      // Free memory after extraction
      chunkBuffer = Buffer.alloc(0); // Clear buffer
      
    } catch (pdfParseError: any) {
      const errorMsg = pdfParseError?.message || String(pdfParseError);
      
      // Use general corrupted PDF detection
      if (isCorruptedPdfError(pdfParseError)) {
        console.warn(`⚠️ pdf-parse encountered corrupted PDF for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
      } else {
        console.warn(`⚠️ pdf-parse failed for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
      }
      text = ''; // Will trigger OCR fallback
    }
    
    // Step 3b: Check text quality (characters per page threshold)
    const pagesInChunk = endPage - startPage + 1;
    const charsPerPage = text.length / pagesInChunk;
    const MIN_CHARS_PER_PAGE = parseInt(process.env.MIN_CHARS_PER_PAGE || '50', 10);
    
    // Step 3c: Fall back to OCR only if needed
    if (requiresOCR && (text.trim().length === 0 || charsPerPage < MIN_CHARS_PER_PAGE)) {
      console.log(`⚠️ Low text quality (${charsPerPage.toFixed(1)} chars/page), falling back to OCR for chunk ${chunkIndex}...`);
      try {
        const ocrResult = await ocrPdfBuffer(chunkBuffer, ocrJobs);
        // ocrPdfBuffer returns { text, outPdfPath, workdir }
        
        // Free chunk buffer immediately after OCR
        chunkBuffer = Buffer.alloc(0);
        
        // Read the OCR'd PDF file
        processedPdfBuffer = await fs.readFile(ocrResult.outPdfPath);
        // Use the text from OCR sidecar, or re-extract
        if (ocrResult.text && ocrResult.text.trim().length > 0) {
          text = ocrResult.text;
          console.log(`✅ OCR completed for chunk ${chunkIndex}, using OCR sidecar text: ${text.length} characters`);
        } else {
        // Re-extract text after OCR using pdf-parse
          try {
            // Validate PDF buffer before parsing
            if (!processedPdfBuffer || processedPdfBuffer.length === 0) {
              throw new Error('PDF buffer is empty or null');
            }
            
            // Check if buffer starts with PDF header
            const pdfHeader = processedPdfBuffer.subarray(0, 4).toString();
            if (pdfHeader !== '%PDF') {
              throw new Error('Invalid PDF header - buffer may be corrupted');
            }
            
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const pdfParse = require('pdf-parse');
            // Suppress pdf-parse warnings (it uses console.log and console.warn for font/format warnings)
            const originalWarn = console.warn;
            const originalLog = console.log;
            const originalError = console.error;
            console.warn = () => {};
            console.log = () => {};
            // Suppress pdf-parse internal errors that might be logged
            console.error = (message?: any, ...optionalParams: any[]) => {
              // Suppress pdf-parse worker errors and FormatError messages
              const msgStr = String(message || '');
              if (msgStr.includes('pdf.worker.js') || 
                  msgStr.includes('FormatError') || 
                  msgStr.includes('Bad encoding') ||
                  msgStr.includes('flate stream')) {
                return;
              }
              originalError(message, ...optionalParams);
            };
            
            // Wrap in timeout to prevent hanging on corrupted PDFs
            let parseResolved2 = false;
            const parsePromise = pdfParse(processedPdfBuffer).then((res: any) => {
              parseResolved2 = true;
              return res;
            }).catch((err: any) => {
              parseResolved2 = true;
              // Ensure all errors are properly caught, including FormatError
              throw err;
            });
            
            const timeoutPromise = new Promise((_, reject) => 
              setTimeout(() => {
                if (!parseResolved2) {
                  reject(new Error('pdf-parse timeout after 30 seconds'));
                }
              }, 30000)
            );
            
            // Wrap Promise.race in additional try/catch to catch any errors that might escape
            let res: any;
            try {
              res = await Promise.race([parsePromise, timeoutPromise]);
            } catch (raceError: any) {
              // Re-throw to be caught by outer catch block
              throw raceError;
            }
            console.warn = originalWarn;
            console.log = originalLog;
            console.error = originalError;
            text = String(res?.text || '');
            console.log(`✅ pdf-parse extraction after OCR completed: ${text.length} characters`);
          } catch (pdfParseError2: any) {
            const errorMsg = pdfParseError2?.message || String(pdfParseError2);
            
            // Use general corrupted PDF detection
            if (isCorruptedPdfError(pdfParseError2)) {
              console.warn(`⚠️ pdf-parse encountered corrupted PDF after OCR for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
            } else {
              console.warn(`⚠️ pdf-parse failed after OCR for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
            }
            text = '';
          }
        }
        console.log(`✅ OCR completed for chunk ${chunkIndex}, extracted ${text.length} characters`);
        
        // Cleanup OCR temp directory immediately
        try {
          await fs.rm(ocrResult.workdir, { recursive: true, force: true });
        } catch (cleanupError) {
          console.warn(`⚠️ Could not cleanup OCR temp directory: ${cleanupError}`);
        }
        
        // Free processed buffer after use
        processedPdfBuffer = Buffer.alloc(0);
        
        // Force GC after OCR
        optimizeMemory();
        
      } catch (ocrError: any) {
        console.warn(`⚠️ OCR failed for chunk ${chunkIndex}, using original PDF:`, ocrError.message);
        processedPdfBuffer = chunkBuffer;
        // Keep the original text extraction result
      }
    } else {
      console.log(`✅ Sufficient text found (${charsPerPage.toFixed(1)} chars/page), skipping OCR for chunk ${chunkIndex}`);
    }
    
    // Step 4: Use extracted text (already extracted above)
    
    if (!text || text.trim().length === 0) {
      console.warn(`⚠️ No text extracted from chunk ${chunkIndex}`);
      await updateChunkProgress(jobId, chunkIndex, 'completed', 0);
      return {
        success: true,
        chunkIndex,
        textLength: 0,
        chunksIndexed: 0
      };
    }
    
    console.log(`📄 Extracted ${text.length} characters from chunk ${chunkIndex}`);
    
    // Step 5: Chunk text with legal structure
    console.log(`✂️ Chunking text for chunk ${chunkIndex}...`);
    const textChunks = chunkWithLegalStructure(text, { chunkSize: 2000, overlap: 200 });
    
    if (textChunks.length === 0) {
      console.warn(`⚠️ No text chunks created for chunk ${chunkIndex}`);
      await updateChunkProgress(jobId, chunkIndex, 'completed', text.length);
      return {
        success: true,
        chunkIndex,
        textLength: text.length,
        chunksIndexed: 0
      };
    }
    
    console.log(`📦 Created ${textChunks.length} text chunks for page chunk ${chunkIndex}`);
    
    // Step 6: Extract entities from the full text (enrich before embedding)
    // Use non-blocking approach - continue even if entity extraction fails
    console.log(`🔍 Extracting entities for chunk ${chunkIndex}...`);
    let entities;
    try {
      entities = await extractEntitiesFromText(text);
      console.log(`✅ Extracted entities for chunk ${chunkIndex}:`, {
        judiciary: entities.judiciary?.length || 0,
        parties: entities.parties?.length || 0,
        dates: entities.dates?.length || 0,
        jurisdictions: entities.jurisdictions?.length || 0,
        case_names: entities.case_names?.length || 0,
        topics: entities.topics?.length || 0,
        case_numbers: entities.case_numbers?.length || 0,
        language: entities.language || []
      });
    } catch (entityError: any) {
      console.warn(`⚠️ Entity extraction failed for chunk ${chunkIndex}, continuing without entities:`, entityError?.message || entityError);
      entities = {}; // Continue with empty entities
    }
    
    // Step 7: Generate embeddings in batches to avoid token limit
    console.log(`🧠 Generating embeddings for chunk ${chunkIndex} (${textChunks.length} chunks)...`);
    
    // text-embedding-3-small has a max of 8192 tokens per request
    // Some text can tokenize very densely (1-2 chars per token with numbers/special chars)
    // Example: 9290 chars = 9118 tokens (1.02 chars/token) - way denser than expected!
    const MAX_TOKENS_PER_REQUEST = 8192; // text-embedding-3-small limit
    const ESTIMATED_CHARS_PER_TOKEN = 2; // Very conservative: 2 chars per token (worst case)
    const MAX_CHARS_PER_CHUNK = 5000; // Hard limit: ~2500 tokens max per chunk (safety margin)
    const MAX_CHARS_PER_BATCH = (MAX_TOKENS_PER_REQUEST * ESTIMATED_CHARS_PER_TOKEN) * 0.4; // 40% safety margin
    
    // Adaptive batch size based on memory usage and chunk sizes
    const currentMemMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
    let EMBEDDING_BATCH_SIZE;
    
    // Calculate max safe batch size based on chunk sizes
    const avgChunkSize = textChunks.length > 0 ? 
      textChunks.reduce((sum, c) => sum + c.text.length, 0) / textChunks.length : 2000;
    const maxBatchBySize = Math.max(1, Math.floor(MAX_CHARS_PER_BATCH / avgChunkSize));
    
    if (currentMemMB > 700) {
      EMBEDDING_BATCH_SIZE = Math.min(3, maxBatchBySize); // Very small batches if memory high
      console.warn(`⚠️ High memory (${currentMemMB}MB), using small batch size: ${EMBEDDING_BATCH_SIZE}`);
    } else if (currentMemMB > 600) {
      EMBEDDING_BATCH_SIZE = Math.min(5, maxBatchBySize); // Small batches if memory moderate
      console.warn(`⚠️ Moderate memory (${currentMemMB}MB), using batch size: ${EMBEDDING_BATCH_SIZE}`);
    } else if (fileSizeMB > 100) {
      EMBEDDING_BATCH_SIZE = Math.min(5, maxBatchBySize); // Small batches for large files
    } else {
      // Start with batch size of 5 to be conservative (reduced from 50)
      EMBEDDING_BATCH_SIZE = Math.min(5, maxBatchBySize);
    }
    
    console.log(`📊 Embedding batch configuration: max=${EMBEDDING_BATCH_SIZE}, avgChunkSize=${Math.round(avgChunkSize)}, maxBatchChars=${Math.round(MAX_CHARS_PER_BATCH)}`);
    let allVectors: number[][] = [];
    let modelVersion: string | undefined;
    let indexedCount = 0;
    
    // Get S3 URL once (reused for all batches)
    const s3Url = await getS3DownloadUrl(key, 86400); // 24 hour expiry
    
    // Process embeddings in batches
    for (let i = 0; i < textChunks.length; i += EMBEDDING_BATCH_SIZE) {
      // Check memory before each batch
      const batchMemMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
      if (batchMemMB > 900) { // 90% of 1GB
        console.warn(`⚠️ Memory critical (${batchMemMB}MB), stopping embedding at batch ${i}/${textChunks.length} for chunk ${chunkIndex}`);
        break; // Stop processing to prevent OOM
      }
      
      const batchEnd = Math.min(i + EMBEDDING_BATCH_SIZE, textChunks.length);
      const batch = textChunks.slice(i, batchEnd);
      
      console.log(`📦 Processing embedding batch ${i}-${batchEnd} (Memory: ${batchMemMB}MB)`);
      
      // First check: ensure no individual chunk exceeds character limit
      const oversizedChunks = batch.filter(c => c.text.length > MAX_CHARS_PER_CHUNK);
      if (oversizedChunks.length > 0) {
        console.warn(`⚠️ Found ${oversizedChunks.length} chunks exceeding ${MAX_CHARS_PER_CHUNK} chars, processing individually...`);
        // Process individually to handle oversized chunks
        for (const singleChunk of batch) {
          try {
            if (singleChunk.text.length > MAX_CHARS_PER_CHUNK) {
              console.warn(`⚠️ Chunk exceeds character limit (${singleChunk.text.length}/${MAX_CHARS_PER_CHUNK} chars), using zero vector`);
              const zeroVector = new Array(1536).fill(0);
              allVectors.push(zeroVector);
              continue;
            }
            const chunkTokens = Math.ceil(singleChunk.text.length / ESTIMATED_CHARS_PER_TOKEN);
            if (chunkTokens > MAX_TOKENS_PER_REQUEST * 0.8) {
              console.warn(`⚠️ Single chunk exceeds token limit (${chunkTokens} tokens), using zero vector`);
              const zeroVector = new Array(1536).fill(0);
              allVectors.push(zeroVector);
              continue;
            }
            const embedRes = await aiService.embed([singleChunk.text]);
            const vector = Array.isArray(embedRes) ? embedRes[0].vector : embedRes.vector;
            if (!modelVersion) {
              modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
            }
            allVectors.push(vector);
          } catch (embedError: any) {
            console.error(`❌ Failed to embed chunk: ${embedError?.message?.substring(0, 100)}`);
            const zeroVector = new Array(1536).fill(0);
            allVectors.push(zeroVector);
          }
        }
        continue;
      }
      
      // Check if batch exceeds token limit by character count
      const batchChars = batch.reduce((sum, c) => sum + c.text.length, 0);
      const batchTokens = Math.ceil(batchChars / ESTIMATED_CHARS_PER_TOKEN);
      
      // Validate batch doesn't exceed token limit
      if (batchTokens > MAX_TOKENS_PER_REQUEST * 0.95) {
        console.warn(`⚠️ Batch exceeds token limit (${batchTokens}/${MAX_TOKENS_PER_REQUEST} tokens, ${batchChars} chars), processing ${batch.length} chunks individually...`);
        for (const singleChunk of batch) {
          try {
            // Check character limit first (more reliable than token estimation)
            if (singleChunk.text.length > MAX_CHARS_PER_CHUNK) {
              console.warn(`⚠️ Single chunk exceeds character limit (${singleChunk.text.length}/${MAX_CHARS_PER_CHUNK} chars), using zero vector`);
              // Create a zero vector as placeholder
              const zeroVector = new Array(1536).fill(0);
              const chunk_id = uuidv4();
              const now = new Date().toISOString();
              await indexChunk({
                chunk_id,
                doc_id: itemId || jobId,
                original_file_name: key.split('/').pop(),
                s3_url: s3Url,
                s3_key: key,
                text: singleChunk.text,
                page_start: startPage,
                page_end: endPage,
                page_number: startPage,
                section_title: singleChunk.sectionTitle,
                clause_number: singleChunk.clauseNumber,
                source_context: singleChunk.sourceContext,
                start_index: singleChunk.startIndex,
                end_index: singleChunk.endIndex,
                knn_vector: zeroVector,
                model_version: String(modelVersion || ''),
                created_at: now,
                tenant_id: tenantId,
                judiciary: entities.judiciary || [],
                parties: entities.parties || [],
                dates: entities.dates || [],
                jurisdictions: entities.jurisdictions || [],
                case_names: entities.case_names || [],
                topics: entities.topics || [],
                case_numbers: entities.case_numbers || [],
                language: entities.language || []
              });
              indexedCount++;
              continue;
            }
            
            const embedRes = await aiService.embed([singleChunk.text]);
            const vector = Array.isArray(embedRes) ? embedRes[0].vector : embedRes.vector;
            if (!modelVersion) {
              modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
            }
            
            // Index immediately
            const chunk_id = uuidv4();
    const now = new Date().toISOString();
            await indexChunk({
              chunk_id,
              doc_id: itemId || jobId,
              original_file_name: key.split('/').pop(),
              s3_url: s3Url,
              s3_key: key,
              text: singleChunk.text,
              page_start: startPage,
              page_end: endPage,
              page_number: startPage,
              section_title: singleChunk.sectionTitle,
              clause_number: singleChunk.clauseNumber,
              source_context: singleChunk.sourceContext,
              start_index: singleChunk.startIndex,
              end_index: singleChunk.endIndex,
              knn_vector: vector,
              model_version: String(modelVersion || ''),
              created_at: now,
              tenant_id: tenantId,
              judiciary: entities.judiciary || [],
              parties: entities.parties || [],
              dates: entities.dates || [],
              jurisdictions: entities.jurisdictions || [],
              case_names: entities.case_names || [],
              topics: entities.topics || [],
              case_numbers: entities.case_numbers || [],
              language: entities.language || []
            });
            indexedCount++;
          } catch (embedError: any) {
            const errorMsg = embedError?.message || String(embedError);
            console.error(`❌ Failed to embed chunk ${i} in page chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
            // Continue with next chunk - don't fail entire batch
          }
        }
        continue;
      }
      
      try {
        // Generate embeddings for this batch
        const batchTexts = batch.map(c => c.text);
        
        // Double-check batch size before embedding
        const finalBatchTokens = Math.ceil(batchTexts.reduce((sum, t) => sum + t.length, 0) / ESTIMATED_CHARS_PER_TOKEN);
        if (finalBatchTokens > MAX_TOKENS_PER_REQUEST * 0.95) {
          console.warn(`⚠️ Final batch check: exceeds token limit (${finalBatchTokens}/${MAX_TOKENS_PER_REQUEST} tokens), reducing batch size`);
          // Process individually instead
          for (const singleChunk of batch) {
            try {
              // Check character limit first
              if (singleChunk.text.length > MAX_CHARS_PER_CHUNK) {
                console.warn(`⚠️ Single chunk exceeds character limit (${singleChunk.text.length}/${MAX_CHARS_PER_CHUNK} chars), using zero vector`);
                const zeroVector = new Array(1536).fill(0);
                allVectors.push(zeroVector);
                continue;
              }
              const chunkTokens = Math.ceil(singleChunk.text.length / ESTIMATED_CHARS_PER_TOKEN);
              if (chunkTokens > MAX_TOKENS_PER_REQUEST * 0.8) {
                console.warn(`⚠️ Single chunk exceeds token limit (${chunkTokens} tokens), using zero vector`);
                const zeroVector = new Array(1536).fill(0);
                allVectors.push(zeroVector);
                continue;
              }
              const embedRes = await aiService.embed([singleChunk.text]);
              const vector = Array.isArray(embedRes) ? embedRes[0].vector : embedRes.vector;
              if (!modelVersion) {
                modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
              }
              allVectors.push(vector);
            } catch (embedError: any) {
              console.error(`❌ Failed to embed individual chunk: ${embedError?.message?.substring(0, 100)}`);
              // Use zero vector as fallback
              const zeroVector = new Array(1536).fill(0);
              allVectors.push(zeroVector);
            }
          }
          continue;
        }
        
        const embedRes = await aiService.embed(batchTexts);
        const vectors = Array.isArray(embedRes) ? embedRes.map(e => e.vector) : [embedRes.vector];
        if (!modelVersion) {
          modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
        }
        allVectors.push(...vectors);
        
        // Index each chunk in this batch
        const now = new Date().toISOString();
        for (let j = 0; j < batch.length; j++) {
          const chunkData = batch[j];
      const chunk_id = uuidv4();
      
      await indexChunk({
        chunk_id,
        doc_id: itemId || jobId,
        original_file_name: key.split('/').pop(),
        s3_url: s3Url,
        s3_key: key,
            text: chunkData.text,
            page_start: startPage,
            page_end: endPage,
            page_number: startPage,
            section_title: chunkData.sectionTitle,
            clause_number: chunkData.clauseNumber,
            source_context: chunkData.sourceContext,
            start_index: chunkData.startIndex,
            end_index: chunkData.endIndex,
            knn_vector: vectors[j],
        model_version: String(modelVersion || ''),
        created_at: now,
            tenant_id: tenantId,
            judiciary: entities.judiciary || [],
            parties: entities.parties || [],
            dates: entities.dates || [],
            jurisdictions: entities.jurisdictions || [],
            case_names: entities.case_names || [],
            topics: entities.topics || [],
            case_numbers: entities.case_numbers || [],
            language: entities.language || []
          });
          indexedCount++;
        }
        
        // Clear batch data to help GC
        batch.length = 0;
        
        // Free memory after each batch
        optimizeMemory();
        
        // Small delay to allow GC to run
        await new Promise(resolve => setTimeout(resolve, 100));
        
      } catch (batchError: any) {
        const errorMsg = batchError?.message || String(batchError);
        const isTokenLimit = errorMsg.includes('max_tokens') || 
                            errorMsg.includes('token length') ||
                            errorMsg.includes('requested') ||
                            errorMsg.includes('context length');
        
        if (isTokenLimit) {
          console.warn(`⚠️ Batch ${i}-${batchEnd} exceeded token limit, processing chunks individually...`);
          // Retry each chunk individually
          for (const singleChunk of batch) {
            try {
              const chunkTokens = Math.ceil(singleChunk.text.length / ESTIMATED_CHARS_PER_TOKEN);
              if (chunkTokens > MAX_TOKENS_PER_REQUEST * 0.9) {
                console.warn(`⚠️ Individual chunk exceeds limit (${chunkTokens} tokens), using zero vector`);
                const zeroVector = new Array(1536).fill(0);
                const chunk_id = uuidv4();
                const now = new Date().toISOString();
                await indexChunk({
                  chunk_id,
                  doc_id: itemId || jobId,
                  original_file_name: key.split('/').pop(),
                  s3_url: s3Url,
                  s3_key: key,
                  text: singleChunk.text,
                  page_start: startPage,
                  page_end: endPage,
                  page_number: startPage,
                  section_title: singleChunk.sectionTitle,
                  clause_number: singleChunk.clauseNumber,
                  source_context: singleChunk.sourceContext,
                  start_index: singleChunk.startIndex,
                  end_index: singleChunk.endIndex,
                  knn_vector: zeroVector,
                  model_version: String(modelVersion || ''),
                  created_at: now,
                  tenant_id: tenantId,
                  judiciary: entities.judiciary || [],
                  parties: entities.parties || [],
                  dates: entities.dates || [],
                  jurisdictions: entities.jurisdictions || [],
                  case_names: entities.case_names || [],
                  topics: entities.topics || [],
                  case_numbers: entities.case_numbers || [],
                  language: entities.language || []
                });
                indexedCount++;
                continue;
              }
              
              const embedRes = await aiService.embed([singleChunk.text]);
              const vector = Array.isArray(embedRes) ? embedRes[0].vector : embedRes.vector;
              if (!modelVersion) {
                modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
              }
              
              // Index immediately
              const chunk_id = uuidv4();
              const now = new Date().toISOString();
              await indexChunk({
                chunk_id,
                doc_id: itemId || jobId,
                original_file_name: key.split('/').pop(),
                s3_url: s3Url,
                s3_key: key,
                text: singleChunk.text,
                page_start: startPage,
                page_end: endPage,
                page_number: startPage,
                section_title: singleChunk.sectionTitle,
                clause_number: singleChunk.clauseNumber,
                source_context: singleChunk.sourceContext,
                start_index: singleChunk.startIndex,
                end_index: singleChunk.endIndex,
                knn_vector: vector,
                model_version: String(modelVersion || ''),
                created_at: now,
                tenant_id: tenantId,
                judiciary: entities.judiciary || [],
                parties: entities.parties || [],
                dates: entities.dates || [],
                jurisdictions: entities.jurisdictions || [],
                case_names: entities.case_names || [],
                topics: entities.topics || [],
                case_numbers: entities.case_numbers || [],
                language: entities.language || []
              });
              indexedCount++;
            } catch (embedError: any) {
              const embedErrorMsg = embedError?.message || String(embedError);
              if (embedErrorMsg.includes('max_tokens') || embedErrorMsg.includes('token')) {
                console.warn(`⚠️ Individual chunk still exceeds token limit, using zero vector`);
                const zeroVector = new Array(1536).fill(0);
                // Store the vector anyway
              } else {
                console.error(`❌ Failed to embed individual chunk in page chunk ${chunkIndex}: ${embedErrorMsg.substring(0, 200)}`);
              }
              // Continue with next chunk
            }
          }
        } else {
          console.error(`❌ Failed to embed batch ${i}-${batchEnd} in page chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
          // Continue with next batch - don't fail entire chunk processing
        }
      }
    }
    
    console.log(`✅ Generated and indexed ${indexedCount} embeddings for chunk ${chunkIndex} (out of ${textChunks.length} chunks)`);
    
    // Clear text chunks to free memory
    textChunks.length = 0;
    text = '';
    
    // Step 8: Update chunk progress
    await updateChunkProgress(jobId, chunkIndex, 'completed', 0);
    
    // Step 10: Cleanup temp files immediately
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    
    // Aggressive memory cleanup
    optimizeMemory();
    
    logMemoryUsage(`after completing chunk ${chunkIndex}`);
    
    console.log(`🎉 Page chunk ${chunkIndex} processing completed successfully`);
    
    return {
      success: true,
      chunkIndex,
      textLength: text.length,
      chunksIndexed: textChunks.length
    };
    
  } catch (error: any) {
    console.error(`❌ Failed to process page chunk ${chunkIndex}:`, error);
    
    // Update chunk progress to failed
    await updateChunkProgress(jobId, chunkIndex, 'failed', 0, error.message);
    
    // Cleanup
    try {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    } catch (cleanupError) {
      console.warn('⚠️ Could not cleanup temp directory:', cleanupError);
    }
    
    return {
      success: false,
      chunkIndex,
      textLength: 0,
      chunksIndexed: 0,
      error: error.message
    };
  }
}

