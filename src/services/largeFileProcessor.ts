// services/largeFileProcessor.ts - Process large PDF files with OCR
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
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const BUCKET = process.env.AWS_S3_BUCKET as string;

interface LargeFileProcessingOptions {
  bucket?: string;
  key: string;
  itemId?: string;
  tenantId?: string;
  userId?: string;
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
    
    console.log(`✅ Converted PDF to ${imageFiles.length} images`);
    return imageFiles;
  } catch (error: any) {
    console.error('❌ PDF to image conversion failed:', error);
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
    
    console.log(`🤖 Using GPT-4 vision fallback for chunk ${chunkIndex} (${imageFiles.length} pages)`);
    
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
          prompt: `Extract all text from this document page. Include:
1. All readable text content (preserve formatting, line breaks, and structure)
2. Headers, footers, and page numbers
3. Tables, lists, and structured data
4. Any visible metadata or annotations

Provide the text exactly as it appears, maintaining the document structure. If there are multiple columns, preserve the column layout.`,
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
        console.warn(`⚠️ GPT-4 vision failed for page ${pageNum} of chunk ${chunkIndex}:`, pageError.message);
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
      console.warn('⚠️ Could not cleanup GPT-4 fallback temp directory:', cleanupError);
    }
    throw error;
  }
}

/**
 * Download a file from S3 to /tmp directory
 * This avoids loading the entire file into memory
 */
async function downloadFromS3ToFile(bucket: string, key: string, outputPath: string): Promise<void> {
  // console.log(`⬇️ Downloading from S3: s3://${bucket}/${key}`);
  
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
        // console.log(`✅ Downloaded to: ${outputPath}`);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}

/**
 * Process a large PDF file with OCR in chunks
 * This is the main function for handling files > 100MB that need OCR
 */
export async function processLargePdfWithOCR(options: LargeFileProcessingOptions): Promise<ProcessingResult> {
  const {
    bucket = BUCKET,
    key,
    itemId,
    tenantId,
    userId,
    pagesPerChunk = 20,
    ocrJobs = '1' // Single thread for low memory usage
  } = options;
  
  console.log('🚀 Processing large PDF:', key);
  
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
      console.warn('⚠️ PDF splitting failed, trying with smaller chunks:', splitError.message);
      
      // Try with smaller chunks (25 pages instead of 50)
      try {
        const result = await splitPdfBufferIntoChunks(pdfBuffer, 25);
        chunks = result.chunks;
        splitWorkdir = result.workdir;
        workdir = splitWorkdir;
        console.log('✅ PDF split with smaller chunks (25 pages)');
      } catch (smallerError: any) {
        console.warn('⚠️ Even smaller chunks failed, trying with 10 pages:', smallerError.message);
        
        // Try with even smaller chunks (10 pages)
        const result = await splitPdfBufferIntoChunks(pdfBuffer, 10);
        chunks = result.chunks;
        splitWorkdir = result.workdir;
        workdir = splitWorkdir;
        console.log('✅ PDF split with very small chunks (10 pages)');
      }
    }
    
    // Free memory after splitting
    optimizeMemory();
    
    console.log(`📄 PDF: ${fileSizeMB}MB, ${chunks.length} chunks`);
    const chunkResults: Array<{ text: string; chunkIndex: number }> = [];
    
    for (let i = 0; i < chunks.length; i++) {
      const chunkPath = chunks[i];
      const chunkIndex = i + 1;
      
      console.log(`📄 Chunk ${chunkIndex}/${chunks.length}`);
      
      try {
        // Read chunk file
        const chunkBuffer = await fs.readFile(chunkPath);
        
        // Perform OCR on this chunk (single-threaded, low RAM)
        // For image-based PDFs, skip OCR and use GPT-4 vision directly
        let ocrResult;
        try {
          ocrResult = await ocrPdfBuffer(chunkBuffer, ocrJobs);
          console.log(`✅ Chunk ${chunkIndex}: ${ocrResult.text.length} chars`);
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
            console.log(`🖼️ Chunk ${chunkIndex} appears to be image-based (OCR error detected), skipping OCR and using GPT-4 vision directly`);
          } else {
            console.warn(`⚠️ OCR failed for chunk ${chunkIndex}, trying GPT-4 vision fallback:`, ocrError.message);
          }
          
          try {
            // Use GPT-4 vision for image-based PDFs or as fallback
            ocrResult = await extractTextWithGPT4Vision(chunkBuffer, chunkIndex);
            console.log(`✅ Chunk ${chunkIndex} (GPT-4 vision): ${ocrResult.text.length} chars`);
          } catch (gpt4Error: any) {
            console.error(`❌ GPT-4 vision also failed for chunk ${chunkIndex}:`, gpt4Error.message);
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
            console.warn(`⚠️ Could not cleanup OCR temp directory for chunk ${chunkIndex}:`, cleanupError);
          }
        }
        
        // Delete the chunk file to free disk space
        await fs.unlink(chunkPath);
        
        // Force garbage collection after each chunk
        optimizeMemory();
        
      } catch (chunkError) {
        console.error(`❌ Failed to process chunk ${chunkIndex}:`, chunkError);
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
    
    console.log(`📝 Combined: ${combinedText.length} chars`);
    
    if (combinedText.length === 0) {
      throw new Error('No text extracted from any chunks');
    }
    
    // Step 5: Extract entities from full text (enrichment before embedding)
    console.log('🔍 Extracting entities from document...');
    const entities = await extractEntitiesFromText(combinedText);
    console.log('✅ Extracted entities:', {
      judiciary: entities.judiciary?.length || 0,
      parties: entities.parties?.length || 0,
      dates: entities.dates?.length || 0,
      jurisdictions: entities.jurisdictions?.length || 0,
      case_names: entities.case_names?.length || 0,
      topics: entities.topics?.length || 0,
      case_numbers: entities.case_numbers?.length || 0,
      language: entities.language || []
    });
    
    // Step 6: Chunk the text for indexing
    const textChunks = chunkWithLegalStructure(combinedText, { chunkSize: 2000, overlap: 200 });
    console.log(`📦 Text chunks: ${textChunks.length}`);
    
    // Step 7: Generate embeddings and index
    
    // text-embedding-3-small has a max of 8192 tokens per request
    const MAX_TOKENS_PER_REQUEST = 8192;
    const ESTIMATED_CHARS_PER_TOKEN = 4;
    const MAX_CHARS_PER_BATCH = (MAX_TOKENS_PER_REQUEST * ESTIMATED_CHARS_PER_TOKEN) * 0.6; // 60% safety
    
    // Calculate adaptive batch size
    const avgChunkSize = textChunks.length > 0 ? 
      textChunks.reduce((sum, c) => sum + c.text.length, 0) / textChunks.length : 2000;
    const maxBatchBySize = Math.max(1, Math.floor(MAX_CHARS_PER_BATCH / avgChunkSize));
    const EMBEDDING_BATCH_SIZE = Math.min(5, maxBatchBySize); // Conservative batch size
    
    console.log(`📊 Embedding config: batch=${EMBEDDING_BATCH_SIZE}, avgChunkSize=${Math.round(avgChunkSize)}`);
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
          console.warn(`⚠️ Batch exceeds token limit (${batchTokens}/${MAX_TOKENS_PER_REQUEST}), processing individually...`);
          // Process chunks individually
          const vectors = [];
          let modelVersion: string | undefined;
          for (const text of batchTexts) {
            const chunkTokens = Math.ceil(text.length / ESTIMATED_CHARS_PER_TOKEN);
            if (chunkTokens > MAX_TOKENS_PER_REQUEST * 0.9) {
              console.warn(`⚠️ Single chunk exceeds limit (${chunkTokens} tokens), using zero vector`);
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
          const { getS3DownloadUrl } = await import('./s3Service');
          const s3Url = await getS3DownloadUrl(key, 86400); // 24 hour expiry
          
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
              knn_vector: vectors[j],
              model_version: String(modelVersion || ''),
              created_at: now,
            });
            
            indexedCount++;
          }
          continue;
        }
        
        const embedRes = await aiService.embed(batchTexts);
        const vectors = Array.isArray(embedRes) ? embedRes.map(e => e.vector) : [embedRes.vector];
        const modelVersion = Array.isArray(embedRes) ? (embedRes[0] as any)?.model : (embedRes as any)?.model;
        
        // Get S3 download URL
        const { getS3DownloadUrl } = await import('./s3Service');
        const s3Url = await getS3DownloadUrl(key, 86400); // 24 hour expiry
        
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
            knn_vector: vectors[j],
            model_version: String(modelVersion || ''),
            created_at: now,
          });
          
          indexedCount++;
        }
        
        // Free memory after each batch
        optimizeMemory();
        
      } catch (batchError) {
        console.error(`❌ Failed to process batch ${Math.floor(i / EMBEDDING_BATCH_SIZE) + 1}:`, batchError);
        throw batchError;
      }
    }
    
    console.log(`✅ Indexed: ${indexedCount} chunks`);
    
    // Step 7: Cleanup
    if (workdir) {
      await fs.rm(workdir, { recursive: true, force: true });
    }
    if (inputFilePath) {
      await fs.unlink(inputFilePath);
    }
    
    console.log('🎉 Processing completed!');
    
    return {
      success: true,
      totalChunks: textChunks.length,
      totalText: combinedText
    };
    
  } catch (error: any) {
    console.error('❌ Large file processing failed:', error);
    
    // Cleanup on error
    try {
      if (workdir) {
        await fs.rm(workdir, { recursive: true, force: true });
      }
      if (inputFilePath) {
        await fs.unlink(inputFilePath);
      }
    } catch (cleanupError) {
      console.warn('⚠️ Could not cleanup temp files:', cleanupError);
    }
    
    return {
      success: false,
      totalChunks: 0,
      totalText: '',
      error: error.message
    };
  }
}

