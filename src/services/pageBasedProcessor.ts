// services/pageBasedProcessor.ts - Process PDFs with many pages using chunking
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { splitPdfBufferIntoChunks } from '../utils/qpdf';
import { ocrPdfBuffer } from '../utils/ocrmypdf';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import { chunkWithLegalStructure } from './chunkService';
import aiService from './aiService';
import { indexChunk } from './searchService';
import { extractEntitiesFromText } from './entityExtractionService';
import { v4 as uuidv4 } from 'uuid';
import { optimizeMemory } from '../utils/memoryUtils';
import { getS3DownloadUrl } from './s3Service';
import logger from '../utils/logger';

const BUCKET = process.env.AWS_S3_BUCKET as string;

interface PageBasedProcessingOptions {
  bucket?: string;
  key: string;
  itemId?: string;
  tenantId?: string;
  userId?: string;
  userAccessList?: string[];
  pagesPerChunk?: number; // Default: 20 pages per chunk
  ocrJobs?: string; // OCR threads (default: '1' for low memory)
}

interface ProcessingResult {
  success: boolean;
  totalChunks: number;
  totalText: string;
  error?: string;
}

/**
 * Download a file from S3 to temp directory
 * This avoids loading the entire file into memory
 */
async function downloadFromS3ToFile(bucket: string, key: string, outputPath: string): Promise<void> {
  // logger.info(`⬇️ Downloading from S3: s3://${bucket}/${key}`);

  const getRes = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bodyStream: any = getRes.Body;

  // Collect all chunks into a buffer, then write to file (cross-platform compatible)
  const chunks: Buffer[] = [];

  return new Promise((resolve, reject) => {
    bodyStream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });

    bodyStream.on('error', (error: any) => {
      reject(error);
    });

    bodyStream.on('end', async () => {
      try {
        // Write all chunks to file as binary
        const buffer = Buffer.concat(chunks);
        await fs.writeFile(outputPath, buffer);
        // logger.info(`✅ Downloaded to: ${outputPath}`);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}

/**
 * Get page count of a PDF using pdf-parse
 * Suppresses warnings from pdf-parse to keep logs clean
 */
async function getPdfPageCount(buffer: Buffer): Promise<number> {
  // Validate PDF magic bytes first
  const pdfHeader = buffer.slice(0, 4).toString();
  if (pdfHeader !== '%PDF') {
    return 0; // Not a PDF
  }

  try {
    // Suppress pdf-parse warnings
    const originalWarn = console.warn;
    console.warn = () => { }; // Suppress warnings

    try {
      // Validate PDF buffer before parsing
      if (!buffer || buffer.length === 0) {
        throw new Error('PDF buffer is empty or null');
      }

      // Check if buffer starts with PDF header
      const pdfHeader = buffer.subarray(0, 4).toString();
      if (pdfHeader !== '%PDF') {
        throw new Error('Invalid PDF header - buffer may be corrupted');
      }

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pdfParse = require('pdf-parse');

      // Suppress pdf-parse errors during execution
      const originalError = console.error;
      console.error = (message?: any, ...optionalParams: any[]) => {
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
      let parseResolved = false;
      const parsePromise = pdfParse(buffer).then((res: any) => {
        parseResolved = true;
        return res;
      }).catch((err: any) => {
        parseResolved = true;
        throw err;
      });

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => {
          if (!parseResolved) {
            reject(new Error('pdf-parse timeout after 30 seconds'));
          }
        }, 30000)
      );

      let res: any;
      try {
        res = await Promise.race([parsePromise, timeoutPromise]);
      } catch (raceError: any) {
        console.error = originalError; // Restore before throwing
        throw raceError;
      }

      // Restore console.error
      console.error = originalError;

      return res?.numpages || 0;
    } finally {
      // Restore console.warn
      console.warn = originalWarn;
    }
  } catch (error) {
    // Don't log warnings here - let caller handle errors
    return 0;
  }
}

/**
 * Process a PDF with many pages using chunked processing
 * This is for files < 100MB but with > 50 pages
 */
export async function processPdfWithManyPages(options: PageBasedProcessingOptions): Promise<ProcessingResult> {
  const {
    bucket = BUCKET,
    key,
    itemId,
    tenantId,
    userId,
    userAccessList,
    pagesPerChunk = 20,
    ocrJobs = '1' // Single thread for low memory usage
  } = options;

  logger.info('🚀 Processing PDF with many pages:', key);

  let workdir: string | null = null;
  let inputFilePath: string | null = null;

  try {
    // Step 1: Download file from S3 to temp file (cross-platform)
    inputFilePath = path.join(os.tmpdir(), `pdf-${uuidv4()}.pdf`);
    await downloadFromS3ToFile(bucket, key, inputFilePath);

    // Check file size
    const stats = await fs.stat(inputFilePath);
    const fileSizeMB = Math.round(stats.size / 1024 / 1024);

    // Step 2: Get page count to determine if chunking is needed
    const pdfBuffer = await fs.readFile(inputFilePath);
    const pageCount = await getPdfPageCount(pdfBuffer);
    logger.info(`📄 PDF: ${pageCount} pages, ${fileSizeMB}MB`);

    // If page count is <= 50, use regular processing
    if (pageCount <= 50) {
      logger.info('📄 Page count <= 50, using regular processing');
      // This would fall back to regular processing
      // For now, we'll still use chunked processing but with smaller chunks
    }

    // Step 3: Split PDF into smaller chunks
    let chunks: string[];
    let splitWorkdir: string;

    try {
      const result = await splitPdfBufferIntoChunks(pdfBuffer, pagesPerChunk);
      chunks = result.chunks;
      splitWorkdir = result.workdir;
      workdir = splitWorkdir;
    } catch (splitError: any) {
      logger.warn('⚠️ PDF splitting failed, trying with smaller chunks:', splitError.message);

      // Try with smaller chunks (25 pages instead of 50)
      try {
        const result = await splitPdfBufferIntoChunks(pdfBuffer, 25);
        chunks = result.chunks;
        splitWorkdir = result.workdir;
        workdir = splitWorkdir;
        logger.info('✅ PDF split with smaller chunks (25 pages)');
      } catch (smallerError: any) {
        logger.warn('⚠️ Even smaller chunks failed, trying with 10 pages:', smallerError.message);

        // Try with even smaller chunks (10 pages)
        const result = await splitPdfBufferIntoChunks(pdfBuffer, 10);
        chunks = result.chunks;
        splitWorkdir = result.workdir;
        workdir = splitWorkdir;
        logger.info('✅ PDF split with very small chunks (10 pages)');
      }
    }

    // Free memory after splitting
    optimizeMemory();

    logger.info(`✂️ Split into ${chunks.length} chunks`);

    // Step 4: Process each chunk sequentially with OCR
    const chunkResults: Array<{ text: string; chunkIndex: number }> = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunkPath = chunks[i];
      const chunkIndex = i + 1;

      logger.info(`📄 Chunk ${chunkIndex}/${chunks.length}`);

      try {
        // Read chunk file
        const chunkBuffer = await fs.readFile(chunkPath);

        // Perform OCR on this chunk (single-threaded, low RAM)
        let ocrResult;
        try {
          ocrResult = await ocrPdfBuffer(chunkBuffer, ocrJobs);
          logger.info(`✅ Chunk ${chunkIndex}: ${ocrResult.text.length} chars`);
        } catch (ocrError: any) {
          logger.warn(`⚠️ OCR failed for chunk ${chunkIndex}, using fallback:`, ocrError.message);
          // Create a fallback result with error message
          ocrResult = {
            text: `[OCR failed for chunk ${chunkIndex} due to PDF corruption: ${ocrError.message}]`,
            workdir: null
          };
        }

        chunkResults.push({
          text: ocrResult.text,
          chunkIndex
        });

        // Clean up chunk OCR temp files
        if (ocrResult.workdir) {
          try {
            await fs.rm(ocrResult.workdir, { recursive: true, force: true });
          } catch (cleanupError) {
            logger.warn(`⚠️ Could not cleanup OCR temp directory for chunk ${chunkIndex}:`, cleanupError);
          }
        }

        // Delete the chunk file to free disk space
        await fs.unlink(chunkPath);

        // Force garbage collection after each chunk
        optimizeMemory();

      } catch (chunkError) {
        logger.error(`❌ Failed to process chunk ${chunkIndex}:`, chunkError);
        // Continue with other chunks even if one fails
        chunkResults.push({
          text: `[Error processing chunk ${chunkIndex}: ${chunkError}]`,
          chunkIndex
        });
      }
    }

    // Step 5: Combine all text
    const combinedText = chunkResults
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
      .map(r => r.text)
      .join('\n\n');

    logger.info(`📝 Combined: ${combinedText.length} chars`);

    if (combinedText.length === 0) {
      throw new Error('No text extracted from any chunks');
    }

    // Step 6: Extract entities from full text (enrichment before embedding)
    logger.info('🔍 Extracting entities from document...');
    const entities = await extractEntitiesFromText(combinedText);
    logger.info('✅ Extracted entities:', {
      judiciary: entities.judiciary?.length || 0,
      parties: entities.parties?.length || 0,
      dates: entities.dates?.length || 0,
      jurisdictions: entities.jurisdictions?.length || 0,
      case_names: entities.case_names?.length || 0,
      topics: entities.topics?.length || 0,
      case_numbers: entities.case_numbers?.length || 0,
      language: entities.language || []
    });

    // Step 7: Chunk the text for indexing
    const textChunks = chunkWithLegalStructure(combinedText, { chunkSize: 2000, overlap: 200 });
    logger.info(`📦 Text chunks: ${textChunks.length}`);

    // Step 8: Generate embeddings and index

    // text-embedding-3-small has a max of 8192 tokens per request
    const MAX_TOKENS_PER_REQUEST = 8192;
    const ESTIMATED_CHARS_PER_TOKEN = 4;
    const MAX_CHARS_PER_BATCH = (MAX_TOKENS_PER_REQUEST * ESTIMATED_CHARS_PER_TOKEN) * 0.6; // 60% safety

    // Calculate adaptive batch size
    const avgChunkSize = textChunks.length > 0 ?
      textChunks.reduce((sum, c) => sum + c.text.length, 0) / textChunks.length : 2000;
    const maxBatchBySize = Math.max(1, Math.floor(MAX_CHARS_PER_BATCH / avgChunkSize));
    const EMBEDDING_BATCH_SIZE = Math.min(5, maxBatchBySize); // Conservative batch size

    logger.info(`📊 Embedding config: batch=${EMBEDDING_BATCH_SIZE}, avgChunkSize=${Math.round(avgChunkSize)}`);
    let indexedCount = 0;

    for (let i = 0; i < textChunks.length; i += EMBEDDING_BATCH_SIZE) {
      const batchEnd = Math.min(i + EMBEDDING_BATCH_SIZE, textChunks.length);
      const batch = textChunks.slice(i, batchEnd);

      try {
        // Generate embeddings for this batch
        const batchTexts = batch.map(c => c.text);

        // Validate batch size before embedding
        const batchTokens = Math.ceil(batchTexts.reduce((sum, t) => sum + t.length, 0) / ESTIMATED_CHARS_PER_TOKEN);
        if (batchTokens > MAX_TOKENS_PER_REQUEST * 0.95) {
          logger.warn(`⚠️ Batch exceeds token limit (${batchTokens}/${MAX_TOKENS_PER_REQUEST}), processing individually...`);
          const vectors = [];
          let modelVersion: string | undefined;
          for (const text of batchTexts) {
            const chunkTokens = Math.ceil(text.length / ESTIMATED_CHARS_PER_TOKEN);
            if (chunkTokens > MAX_TOKENS_PER_REQUEST * 0.9) {
              logger.warn(`⚠️ Single chunk exceeds limit (${chunkTokens} tokens), using zero vector`);
              vectors.push(new Array(1536).fill(0));
            } else {
              const embedRes = await aiService.embed([text]);
              const vector = Array.isArray(embedRes) ? embedRes[0].vector : embedRes.vector;
              vectors.push(vector);
              if (!modelVersion) {
                modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
              }
            }
          }

          // Get S3 download URL
          const s3Url = await getS3DownloadUrl(key, 86400, undefined, bucket); // 24 hour expiry

          // Index each chunk
          const now = new Date().toISOString();
          for (let j = 0; j < batch.length; j++) {
            const chunkData = batch[j];
            const chunk_id = uuidv4();

            await indexChunk({
              chunk_id,
              doc_id: itemId || key,
              s3_url: s3Url,
              s3_key: key,
              text: chunkData.text,
              page_start: chunkData.startIndex,
              page_end: chunkData.endIndex,
              page_number: chunkData.pageNumber,
              section_title: chunkData.sectionTitle,
              clause_number: chunkData.clauseNumber,
              source_context: chunkData.sourceContext,
              start_index: chunkData.startIndex,
              end_index: chunkData.endIndex,
              embedding: vectors[j],
              model_version: String(modelVersion || ''),
              created_at: now,
              user_access_list: userAccessList,
              relationships: entities.relationships,
              citations: entities.citations,
              sequence_number: ((chunkData.pageNumber || 1) * 1000) + j,
            });

            indexedCount++;
          }
          continue;
        }

        const embedRes = await aiService.embed(batchTexts);
        const vectors = Array.isArray(embedRes) ? embedRes.map(e => e.vector) : [embedRes.vector];
        const modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;

        // Get S3 download URL
        const s3Url = await getS3DownloadUrl(key, 86400, undefined, bucket); // 24 hour expiry

        // Index each chunk
        const now = new Date().toISOString();
        for (let j = 0; j < batch.length; j++) {
          const chunkData = batch[j];
          const chunk_id = uuidv4();

          await indexChunk({
            chunk_id,
            doc_id: itemId || key,
            s3_url: s3Url,
            s3_key: key,
            text: chunkData.text,
            page_start: chunkData.startIndex,
            page_end: chunkData.endIndex,
            page_number: chunkData.pageNumber,
            section_title: chunkData.sectionTitle,
            clause_number: chunkData.clauseNumber,
            source_context: chunkData.sourceContext,
            start_index: chunkData.startIndex,
            end_index: chunkData.endIndex,
            embedding: vectors[j],
            model_version: String(modelVersion || ''),
            created_at: now,
            user_access_list: userAccessList,
            relationships: entities.relationships,
            citations: entities.citations,
            sequence_number: (1 * 1000) + j, // Fallback to page 1
          });

          indexedCount++;
        }

        // Free memory after each batch
        optimizeMemory();

      } catch (batchError) {
        logger.error(`❌ Failed to process batch ${Math.floor(i / EMBEDDING_BATCH_SIZE) + 1}:`, batchError);
        throw batchError;
      }
    }

    logger.info(`✅ Indexed: ${indexedCount} chunks`);

    // Step 8: Cleanup
    if (workdir) {
      await fs.rm(workdir, { recursive: true, force: true });
    }
    if (inputFilePath) {
      await fs.unlink(inputFilePath);
    }

    logger.info('🎉 Processing completed!');

    return {
      success: true,
      totalChunks: textChunks.length,
      totalText: combinedText
    };

  } catch (error: any) {
    logger.error('❌ Page-based PDF processing failed:', error);

    // Cleanup on error
    try {
      if (workdir) {
        await fs.rm(workdir, { recursive: true, force: true });
      }
      if (inputFilePath) {
        await fs.unlink(inputFilePath);
      }
    } catch (cleanupError) {
      logger.warn('⚠️ Could not cleanup temp files:', cleanupError);
    }

    return {
      success: false,
      totalChunks: 0,
      totalText: '',
      error: error.message
    };
  }
}
