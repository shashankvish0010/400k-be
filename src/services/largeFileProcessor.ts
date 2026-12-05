// services/largeFileProcessor.ts - Process large PDF files with OCR
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { splitPdfBufferIntoChunks } from '../utils/qpdf';
import { ocrPdfFull } from './ocrApiService';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import { chunkWithLegalStructure } from './chunkService';
import aiService from './aiService';
import { indexChunk, indexPage, indexDocument } from './searchService';
import { extractEntitiesFromText } from './entityExtractionService';
import { v4 as uuidv4 } from 'uuid';
import { optimizeMemory } from '../utils/memoryUtils';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LARGE_FILE_OCR_PROMPT } from '../prompts/largeFilePrompts';
import { getS3DownloadUrl } from './s3Service';
import logger from '../utils/logger';

const run = promisify(execFile);

const BUCKET = process.env.AWS_S3_BUCKET as string;

interface LargeFileProcessingOptions {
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
 * Convert PDF pages to images using ImageMagick
 * Returns array of image file paths
 */
async function convertPdfPagesToImages(pdfPath: string, outputDir: string): Promise<string[]> {
  try {
    // Use ImageMagick to convert PDF pages to JPEG images
    // Format: page-001.jpg, page-002.jpg, etc.
    const outputPattern = path.join(outputDir, 'page-%03d.jpg');

    await run('convert', [
      '-density', '150',      // 150 DPI for good quality without huge files
      '-quality', '85',       // Good JPEG quality
      '-strip',               // Remove metadata
      pdfPath,
      outputPattern
    ]);

    // Find all generated image files
    const files = await fs.readdir(outputDir);
    const imageFiles = files
      .filter(f => f.startsWith('page-') && f.endsWith('.jpg'))
      .sort()
      .map(f => path.join(outputDir, f));

    logger.info(`✅ Converted PDF to ${imageFiles.length} images`);
    return imageFiles;
  } catch (error: any) {
    logger.error('❌ PDF to image conversion failed:', error);
    throw new Error(`Failed to convert PDF pages to images: ${error.message}`);
  }
}

/**
 * Fallback: Use GPT-4 vision to extract text from PDF when OCR fails
 */
async function extractTextWithGPT4Vision(pdfBuffer: Buffer, chunkIndex: number): Promise<{ text: string; workdir: string | null }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `gpt4-fallback-${uuidv4()}-`));
  const pdfPath = path.join(tmp, 'chunk.pdf');

  try {
    // Write PDF to temp file
    await fs.writeFile(pdfPath, pdfBuffer);

    // Convert PDF pages to images
    const imageFiles = await convertPdfPagesToImages(pdfPath, tmp);

    if (imageFiles.length === 0) {
      throw new Error('No images generated from PDF');
    }

    logger.info(`🤖 Using GPT-4 vision fallback for chunk ${chunkIndex} (${imageFiles.length} pages)`);

    const pageTexts: string[] = [];

    // Process each page image with GPT-4 vision
    for (let i = 0; i < imageFiles.length; i++) {
      const imagePath = imageFiles[i];
      const pageNum = i + 1;

      try {
        // Read image as base64
        const imageBuffer = await fs.readFile(imagePath);
        const base64Image = imageBuffer.toString('base64');

        // Analyze with GPT-4 vision
        const analysis = await aiService.analyzeImage({
          image: base64Image,
          mimeType: 'image/jpeg',
          prompt: LARGE_FILE_OCR_PROMPT,
          model: 'gpt-4o',
          temperature: 0.1,
          maxTokens: 4000
        });

        pageTexts.push(`--- Page ${pageNum} ---\n${analysis}`);

        // Clean up image file immediately to save space
        await fs.unlink(imagePath);

        // Small delay to avoid rate limits
        if (i < imageFiles.length - 1) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      } catch (pageError: any) {
        logger.warn(`⚠️ GPT-4 vision failed for page ${pageNum} of chunk ${chunkIndex}:`, pageError.message);
        pageTexts.push(`[Page ${pageNum}: GPT-4 vision extraction failed - ${pageError.message}]`);

        // Clean up image file even on error
        try {
          await fs.unlink(imagePath);
        } catch (cleanupError) {
          // Ignore cleanup errors
        }
      }
    }

    const combinedText = pageTexts.join('\n\n');

    // Clean up PDF file
    try {
      await fs.unlink(pdfPath);
    } catch (cleanupError) {
      // Ignore cleanup errors
    }

    return {
      text: combinedText,
      workdir: tmp
    };

  } catch (error: any) {
    // Cleanup on error
    try {
      await fs.rm(tmp, { recursive: true, force: true });
    } catch (cleanupError) {
      logger.warn('⚠️ Could not cleanup GPT-4 fallback temp directory:', cleanupError);
    }
    throw error;
  }
}

/**
 * Download a file from S3 to /tmp directory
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
 * Process a large PDF file with OCR in chunks
 * This is the main function for handling files > 200MB that need OCR
 */
export async function processLargePdfWithOCR(options: LargeFileProcessingOptions): Promise<ProcessingResult> {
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

  logger.info('🚀 Processing large PDF:', key);

  let workdir: string | null = null;
  let inputFilePath: string | null = null;

  try {
    // Step 1: Download file from S3 to temp file (cross-platform)
    inputFilePath = path.join(os.tmpdir(), `pdf-${uuidv4()}.pdf`);
    await downloadFromS3ToFile(bucket, key, inputFilePath);

    // Check file size
    const stats = await fs.stat(inputFilePath);
    const fileSizeMB = Math.round(stats.size / 1024 / 1024);

    // Step 2: Split PDF into smaller chunks
    const pdfBuffer = await fs.readFile(inputFilePath);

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

    logger.info(`📄 PDF: ${fileSizeMB}MB, ${chunks.length} chunks`);
    const chunkResults: Array<{ text: string; chunkIndex: number }> = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunkPath = chunks[i];
      const chunkIndex = i + 1;

      logger.info(`📄 Chunk ${chunkIndex}/${chunks.length}`);

      try {
        // Read chunk file
        const chunkBuffer = await fs.readFile(chunkPath);

        // Perform OCR on this chunk using mandated AizenOCR API
        let ocrResult;
        try {
          ocrResult = await ocrPdfFull(chunkPath);
          const chunkText = ocrResult.pages.map(p => p.text).join('\n\n');
          logger.info(`✅ Chunk ${chunkIndex}: ${chunkText.length} chars from ${ocrResult.pages.length} pages`);
          
          // Store result with text and pages
          ocrResult = { 
            text: chunkText, 
            pages: ocrResult.pages,
            workdir: null 
          };
        } catch (ocrError: any) {
          const errorMsg = String(ocrError.message || ocrError || '').toLowerCase();
          const errorStack = String(ocrError.stack || '').toLowerCase();
          const errorString = String(ocrError || '').toLowerCase();

          // Check error object properties (e.g., bufferSize indicates image processing issue)
          const hasBufferSize = ocrError.bufferSize !== undefined;
          const errorJson = JSON.stringify(ocrError).toLowerCase();

          // Check if this is an image-related OCR error
          const imageErrorIndicators = [
            'pixreadstreamjpeg',
            'pixreadstream',
            'pixread',
            'image file',
            'cannot be read',
            'bad data',
            'read error',
            'image too small',
            'tesseract.js ocr failed',
            'buffersize',
            'scanline',
            'jpeg',
            'no pix returned',
            'pix not read'
          ];

          const isImageError = hasBufferSize ||
            imageErrorIndicators.some(indicator =>
              errorMsg.includes(indicator) ||
              errorStack.includes(indicator) ||
              errorString.includes(indicator) ||
              errorJson.includes(indicator)
            );

          if (isImageError) {
            logger.info(`🖼️ Chunk ${chunkIndex} appears to be image-based (OCR error detected), skipping OCR and using GPT-4 vision directly`);
          } else {
            logger.warn(`⚠️ OCR failed for chunk ${chunkIndex}, trying GPT-4 vision fallback:`, ocrError.message);
          }

          try {
            // Use GPT-4 vision for image-based PDFs or as fallback
            ocrResult = await extractTextWithGPT4Vision(chunkBuffer, chunkIndex);
            logger.info(`✅ Chunk ${chunkIndex} (GPT-4 vision): ${ocrResult.text.length} chars`);
          } catch (gpt4Error: any) {
            logger.error(`❌ GPT-4 vision also failed for chunk ${chunkIndex}:`, gpt4Error.message);
            // Final fallback: create a result with error message
            ocrResult = {
              text: `[OCR and GPT-4 vision both failed for chunk ${chunkIndex}. OCR error: ${ocrError.message}. GPT-4 error: ${gpt4Error.message}]`,
              workdir: null
            };
          }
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

    // Step 4: Combine all text
    const combinedText = chunkResults
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
      .map(r => r.text)
      .join('\n\n');

    logger.info(`📝 Combined: ${combinedText.length} chars`);

    if (combinedText.length === 0) {
      throw new Error('No text extracted from any chunks');
    }

    // Step 5: Extract entities from full text (Discovery Layer)
    logger.info('🔍 Extracting discovery-grade entities from document...');
    const globalEntities = await extractEntitiesFromText(combinedText, 15000);
    
    // Step 6: Index Document Metadata
    const docIdForIndex = itemId || key;
    await indexDocument({
      doc_id: docIdForIndex,
      title: key.split('/').pop() || 'Untitled Document',
      tenant_id: tenantId,
      doc_type: globalEntities.topics?.[0] || 'Legal Document',
      people_involved: globalEntities.people_involved,
      global_events: globalEntities.events,
      global_incidents: globalEntities.incidents,
      emails_involved: globalEntities.emails_involved,
      jurisdictions: globalEntities.jurisdictions,
      judiciary: globalEntities.judiciary,
      user_access_list: userAccessList,
      relationships: globalEntities.relationships,
      citations: globalEntities.citations,
      created_at: new Date().toISOString()
    });

    // Step 7: Chunk and Group by Page
    const textChunks = chunkWithLegalStructure(combinedText, { chunkSize: 2000, overlap: 200 });
    const chunksByPage: Map<number, typeof textChunks> = new Map();
    textChunks.forEach(c => {
      const pg = c.pageNumber || 1;
      if (!chunksByPage.has(pg)) chunksByPage.set(pg, []);
      chunksByPage.get(pg)!.push(c);
    });

    logger.info(`📦 Text chunks: ${textChunks.length}, Pages: ${chunksByPage.size}`);

    // Step 8: Generate Embeddings (Robust Batching)
    logger.info('🧠 Generating embeddings for fragments...');
    const vectors: number[][] = [];
    let modelVersion: string | undefined;
    
    const chunkTexts = textChunks.map(c => c.text);
    const BATCH_SIZE = 5;
    for (let i = 0; i < chunkTexts.length; i += BATCH_SIZE) {
      const batch = chunkTexts.slice(i, i + BATCH_SIZE);
      const embedRes = await aiService.embed(batch);
      const batchVectors = Array.isArray(embedRes) ? embedRes.map((e: any) => e.vector) : [embedRes.vector];
      vectors.push(...batchVectors);
      if (!modelVersion) {
        modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
      }
      optimizeMemory();
    }

    // Step 9: Index Pages and Fragments
    const s3Url = await getS3DownloadUrl(key, 86400, undefined, bucket);
    const now = new Date().toISOString();
    let totalIndexed = 0;

    for (const [pageNum, pageChunks] of chunksByPage.entries()) {
      const page_id = uuidv4();
      const pageText = pageChunks.map(c => c.text).join(' ');
      const pageEntities = await extractEntitiesFromText(pageText, 5000);
      
      await indexPage({
        page_id,
        doc_id: docIdForIndex,
        page_number: pageNum,
        summary: `Page ${pageNum} analysis`,
        events: pageEntities.events,
        incidents: pageEntities.incidents,
        people_involved: pageEntities.people_involved,
        emails_involved: pageEntities.emails_involved,
        user_access_list: userAccessList,
        relationships: pageEntities.relationships,
        citations: pageEntities.citations,
        sequence_number: pageNum * 1000, // Page sequence base
        ...pageEntities
      });

      for (const chunkData of pageChunks) {
        const chunkIdx = textChunks.indexOf(chunkData);
        const vector = vectors[chunkIdx] || new Array(1536).fill(0);
        
        await indexChunk({
          chunk_id: uuidv4(),
          doc_id: docIdForIndex,
          page_id, // Parent Link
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
          // Precision context inheritance
          events: pageEntities.events,
          incidents: pageEntities.incidents,
          people_involved: pageEntities.people_involved,
          user_access_list: userAccessList,
          relationships: pageEntities.relationships,
          citations: pageEntities.citations,
          sequence_number: (pageNum * 1000) + pageChunks.indexOf(chunkData)
        });
        totalIndexed++;
      }
    }

    logger.info(`✅ Indexed: ${totalIndexed} chunks`);

    // Step 7: Cleanup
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
    logger.error('❌ Large file processing failed:', error);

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

