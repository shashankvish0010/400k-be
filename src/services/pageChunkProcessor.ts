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
import { indexChunk, indexPage, indexDocument } from './searchService';
import { getS3DownloadUrl } from './s3Service';
import { updateChunkProgress } from './documentSplitterService';
import { v4 as uuidv4 } from 'uuid';
import { optimizeMemory, checkMemoryThreshold, logMemoryUsage } from '../utils/memoryUtils';
import { extractEntitiesFromText } from './entityExtractionService';
import { isCorruptedPdfError } from '../utils/pdfErrorHandler';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import logger from '../utils/logger';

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
  userAccessList?: string[];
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
  logger.info(`⬇️ Downloading from S3: s3://${bucket}/${key}`);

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
      logger.info(`✅ Downloaded to: ${outputPath}`);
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
    userAccessList,
    requiresOCR = false,
    ocrJobs = '1',
    contentType = 'application/pdf'
  } = options;

  logger.info(`🔧 Processing page chunk ${chunkIndex}: pages ${startPage}-${endPage}`, {
    jobId,
    key,
    requiresOCR
  });

  // Check memory before starting to prevent OOM
  logMemoryUsage(`before chunk ${chunkIndex}`);
  const memUsage = process.memoryUsage();
  const rssMB = Math.round(memUsage.rss / 1024 / 1024);

  if (rssMB > 800) { // 80% of 1GB dyno limit
    logger.warn(`⚠️ Memory too high (${rssMB}MB), deferring chunk ${chunkIndex} to prevent OOM`);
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
    logger.info(`📄 Downloaded PDF: ${fileSizeMB}MB for chunk ${chunkIndex}`);

    if (fileSizeMB > 50) {
      logger.warn(`⚠️ Large PDF (${fileSizeMB}MB) - using aggressive memory management`);
    }

    logMemoryUsage(`after downloading PDF for chunk ${chunkIndex}`);

    // Step 2: Extract only the pages we need
    logger.info(`✂️ Extracting pages ${startPage}-${endPage} from PDF...`);
    const chunkOutputDir = path.join(tempDir, 'chunks');
    await fs.mkdir(chunkOutputDir, { recursive: true });

    const chunkPdfPath = path.join(tempDir, `chunk-${chunkIndex}.pdf`);
    const isSinglePage = startPage === endPage;

    try {
      // Try using qpdf first (fastest, most reliable)
      const run = promisify(execFile);

      await run('qpdf', [
        fullPdfPath,
        chunkPdfPath,
        '--pages',
        fullPdfPath,
        `${startPage}-${endPage}`,
        '--'
      ]);

      logger.info(`✅ Extracted pages ${startPage}-${endPage} to chunk PDF using qpdf`);

      // Delete full PDF immediately to free up space
      await fs.unlink(fullPdfPath);
      fullPdfPath = null;

      // Force garbage collection after deleting large file
      optimizeMemory();

    } catch (qpdfError: any) {
      // qpdf not available or failed - use fallback
      const qpdfErrorMsg = qpdfError?.message || String(qpdfError);
      logger.warn(`⚠️ qpdf not available (${qpdfErrorMsg.substring(0, 200)}), using fallback method...`);

      if (isSinglePage) {
        // For single-page chunks, just use the full PDF directly
        logger.info(`📄 Single page chunk, using full PDF directly`);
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

          logger.info(`✅ Extracted pages ${startPage}-${endPage} using pdf-lib fallback`);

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
            logger.warn(`⚠️ pdf-lib fallback failed due to corrupted PDF (${pdfLibErrorMsg.substring(0, 200)}), using full PDF with page-range text extraction`);
          } else {
            logger.warn(`⚠️ pdf-lib fallback also failed (${pdfLibErrorMsg.substring(0, 200)}), using full PDF with page-range text extraction`);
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
    logger.info(`📝 Extracting text from chunk ${chunkIndex} using pdf-parse (without OCR first)...`);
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
      console.warn = () => { };
      console.log = () => { };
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
      logger.info(`✅ pdf-parse extraction completed: ${text.length} characters`);

      // Free memory after extraction
      chunkBuffer = Buffer.alloc(0); // Clear buffer

    } catch (pdfParseError: any) {
      const errorMsg = pdfParseError?.message || String(pdfParseError);

      // Use general corrupted PDF detection
      if (isCorruptedPdfError(pdfParseError)) {
        logger.warn(`⚠️ pdf-parse encountered corrupted PDF for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
      } else {
        logger.warn(`⚠️ pdf-parse failed for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
      }
      text = ''; // Will trigger OCR fallback
    }

    // Step 3b: Check text quality (characters per page threshold)
    const pagesInChunk = endPage - startPage + 1;
    const charsPerPage = text.length / pagesInChunk;
    const MIN_CHARS_PER_PAGE = parseInt(process.env.MIN_CHARS_PER_PAGE || '50', 10);

    // Step 3c: Fall back to OCR only if needed
    if (requiresOCR && (text.trim().length === 0 || charsPerPage < MIN_CHARS_PER_PAGE)) {
      logger.info(`⚠️ Low text quality (${charsPerPage.toFixed(1)} chars/page), falling back to OCR for chunk ${chunkIndex}...`);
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
          logger.info(`✅ OCR completed for chunk ${chunkIndex}, using OCR sidecar text: ${text.length} characters`);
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
            console.warn = () => { };
            console.log = () => { };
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
            logger.info(`✅ pdf-parse extraction after OCR completed: ${text.length} characters`);
          } catch (pdfParseError2: any) {
            const errorMsg = pdfParseError2?.message || String(pdfParseError2);

            // Use general corrupted PDF detection
            if (isCorruptedPdfError(pdfParseError2)) {
              logger.warn(`⚠️ pdf-parse encountered corrupted PDF after OCR for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
            } else {
              logger.warn(`⚠️ pdf-parse failed after OCR for chunk ${chunkIndex}: ${errorMsg.substring(0, 200)}`);
            }
            text = '';
          }
        }
        logger.info(`✅ OCR completed for chunk ${chunkIndex}, extracted ${text.length} characters`);

        // Cleanup OCR temp directory immediately
        try {
          await fs.rm(ocrResult.workdir, { recursive: true, force: true });
        } catch (cleanupError) {
          logger.warn(`⚠️ Could not cleanup OCR temp directory: ${cleanupError}`);
        }

        // Free processed buffer after use
        processedPdfBuffer = Buffer.alloc(0);

        // Force GC after OCR
        optimizeMemory();

      } catch (ocrError: any) {
        logger.warn(`⚠️ OCR failed for chunk ${chunkIndex}, using original PDF:`, ocrError.message);
        processedPdfBuffer = chunkBuffer;
        // Keep the original text extraction result
      }
    } else {
      logger.info(`✅ Sufficient text found (${charsPerPage.toFixed(1)} chars/page), skipping OCR for chunk ${chunkIndex}`);
    }

    // Step 4: Use extracted text (already extracted above)

    if (!text || text.trim().length === 0) {
      logger.warn(`⚠️ No text extracted from chunk ${chunkIndex}`);
      await updateChunkProgress(jobId, chunkIndex, 'completed', 0);
      return {
        success: true,
        chunkIndex,
        textLength: 0,
        chunksIndexed: 0
      };
    }

    logger.info(`📄 Extracted ${text.length} characters from chunk ${chunkIndex}`);

    // Step 5: Chunk text with legal structure
    logger.info(`✂️ Chunking text for chunk ${chunkIndex}...`);
    const textChunks = chunkWithLegalStructure(text, { chunkSize: 2000, overlap: 200 });

    if (textChunks.length === 0) {
      logger.warn(`⚠️ No text chunks created for chunk ${chunkIndex}`);
      await updateChunkProgress(jobId, chunkIndex, 'completed', text.length);
      return {
        success: true,
        chunkIndex,
        textLength: text.length,
        chunksIndexed: 0
      };
    }

    logger.info(`📦 Created ${textChunks.length} text chunks for page chunk ${chunkIndex}`);

    // Step 6: Extract entities from the full text (enrich before embedding)
    // Use non-blocking approach - continue even if entity extraction fails
    logger.info(`🔍 Extracting entities for chunk ${chunkIndex}...`);
    let entities;
    try {
      entities = await extractEntitiesFromText(text);
      logger.info(`✅ Extracted entities for chunk ${chunkIndex}:`, {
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
      logger.warn(`⚠️ Entity extraction failed for chunk ${chunkIndex}, continuing without entities:`, entityError?.message || entityError);
      entities = {}; // Continue with empty entities
    }

    // Step 7: Group by Page for Hierarchical Indexing
    const chunksByPage: Map<number, typeof textChunks> = new Map();
    textChunks.forEach(c => {
      const pg = c.pageNumber || startPage;
      if (!chunksByPage.has(pg)) chunksByPage.set(pg, []);
      chunksByPage.get(pg)!.push(c);
    });

    // Step 8: Generate Embeddings (Robust Batching)
    logger.info(`🧠 Generating embeddings for chunk ${chunkIndex} (${textChunks.length} fragments)...`);
    const vectors: number[][] = [];
    let modelVersion: string | undefined;
    const chunkTexts = textChunks.map(c => c.text);
    const EMBEDDING_BATCH_SIZE = 5;

    for (let i = 0; i < chunkTexts.length; i += EMBEDDING_BATCH_SIZE) {
      const batch = chunkTexts.slice(i, i + EMBEDDING_BATCH_SIZE);
      try {
        const embedRes = await aiService.embed(batch);
        const batchVectors = Array.isArray(embedRes) ? embedRes.map((e: any) => e.vector) : [embedRes.vector];
        vectors.push(...batchVectors);
        if (!modelVersion) {
          modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
        }
      } catch (embedError: any) {
        logger.warn(`⚠️ Embedding batch ${i} failed, using zero vectors as fallback:`, embedError.message);
        batch.forEach(() => vectors.push(new Array(1536).fill(0)));
      }
      optimizeMemory();
    }

    // Step 9: Hierarchical Indexing (Pages and Fragments)
    const now = new Date().toISOString();
    let indexedCount = 0;
    const s3Url = await getS3DownloadUrl(key, 86400, undefined, bucket);

    for (const [pageNum, pageChunks] of chunksByPage.entries()) {
      const page_id = uuidv4();
      const pageText = pageChunks.map(c => c.text).join(' ');
      
      // Page-level context extraction
      const pageEntities = await extractEntitiesFromText(pageText, 5000);

      await indexPage({
        page_id,
        doc_id: itemId || jobId,
        tenant_id: tenantId,
        page_number: pageNum,
        summary: `Page ${pageNum} analysis`,
        relationships: pageEntities.relationships,
        citations: pageEntities.citations,
        sequence_number: pageNum * 1000,
        ...pageEntities
      });

      for (const chunkData of pageChunks) {
        const chunkIdx = textChunks.indexOf(chunkData);
        const vector = vectors[chunkIdx] || new Array(1536).fill(0);
        
        await indexChunk({
          chunk_id: uuidv4(),
          doc_id: itemId || jobId,
          page_id, // Link to Parent Page
          s3_url: s3Url,
          s3_key: key,
          text: chunkData.text,
          page_number: pageNum,
          section_title: chunkData.sectionTitle,
          clause_number: chunkData.clauseNumber,
          source_context: chunkData.sourceContext,
          embedding: vector,
          model_version: String(modelVersion || ''),
          created_at: now,
          tenant_id: tenantId,
          // Precision context inheritance from Page Discovery
          events: pageEntities.events,
          incidents: pageEntities.incidents,
          people_involved: pageEntities.people_involved,
          emails_involved: pageEntities.emails_involved,
          user_access_list: userAccessList,
          relationships: pageEntities.relationships,
          citations: pageEntities.citations,
          sequence_number: (pageNum * 1000) + pageChunks.indexOf(chunkData),
          // Merge with global entities if available
          judiciary: entities.judiciary,
          parties: entities.parties,
          jurisdictions: entities.jurisdictions,
          case_names: entities.case_names,
          topics: entities.topics,
          language: entities.language
        });
        indexedCount++;
      }
    }

    logger.info(`✅ Hierarchical Indexing Complete: ${indexedCount} fragments stored for page chunk ${chunkIndex}.`);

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

    logger.info(`🎉 Page chunk ${chunkIndex} processing completed successfully`);

    return {
      success: true,
      chunkIndex,
      textLength: text.length,
      chunksIndexed: textChunks.length
    };

  } catch (error: any) {
    logger.error(`❌ Failed to process page chunk ${chunkIndex}:`, error);

    // Update chunk progress to failed
    await updateChunkProgress(jobId, chunkIndex, 'failed', 0, error.message);

    // Cleanup
    try {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    } catch (cleanupError) {
      logger.warn('⚠️ Could not cleanup temp directory:', cleanupError);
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

