// services/pageBasedProcessor.ts - Process PDFs with many pages using chunking
import fs from 'node:fs/promises';
import path from 'node:path';
import { splitPdfBufferIntoChunks } from '../utils/qpdf';
import { ocrPdfBuffer } from '../utils/ocrmypdf';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import { chunkWithLegalStructure } from './chunkService';
import aiService from './aiService';
import { indexChunk } from './searchService';
import { v4 as uuidv4 } from 'uuid';
import { optimizeMemory } from '../utils/memoryUtils';

const BUCKET = process.env.AWS_S3_BUCKET as string;

interface PageBasedProcessingOptions {
  bucket?: string;
  key: string;
  itemId?: string;
  tenantId?: string;
  userId?: string;
  pagesPerChunk?: number; // Default: 50 pages per chunk
  ocrJobs?: string; // OCR threads (default: '1' for low memory)
}

interface ProcessingResult {
  success: boolean;
  totalChunks: number;
  totalText: string;
  error?: string;
}

/**
 * Download a file from S3 to /tmp directory
 * This avoids loading the entire file into memory
 */
async function downloadFromS3ToFile(bucket: string, key: string, outputPath: string): Promise<void> {
  console.log(`⬇️ Downloading from S3: s3://${bucket}/${key}`);
  
  const getRes = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bodyStream: any = getRes.Body;
  
  // Stream to file to avoid memory issues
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
 * Get page count of a PDF using pdf-parse
 */
async function getPdfPageCount(buffer: Buffer): Promise<number> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pdfParse = require('pdf-parse');
    const res = await pdfParse(buffer);
    return res.numpages || 0;
  } catch (error) {
    console.warn('⚠️ Could not get page count:', error);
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
    pagesPerChunk = 50,
    ocrJobs = '1' // Single thread for low memory usage
  } = options;
  
  console.log('🚀 Starting page-based PDF processing:', {
    bucket,
    key,
    itemId,
    pagesPerChunk,
    ocrJobs
  });
  
  let workdir: string | null = null;
  let inputFilePath: string | null = null;
  
  try {
    // Step 1: Download file from S3 to /tmp/in.pdf
    console.log('📥 Step 1: Downloading file from S3...');
    inputFilePath = '/tmp/in.pdf';
    await downloadFromS3ToFile(bucket, key, inputFilePath);
    
    // Check file size
    const stats = await fs.stat(inputFilePath);
    const fileSizeMB = Math.round(stats.size / 1024 / 1024);
    console.log(`📊 File size: ${fileSizeMB}MB`);
    
    // Step 2: Get page count to determine if chunking is needed
    console.log('📄 Step 2: Getting page count...');
    const pdfBuffer = await fs.readFile(inputFilePath);
    const pageCount = await getPdfPageCount(pdfBuffer);
    console.log(`📄 PDF has ${pageCount} pages`);
    
    // If page count is <= 50, use regular processing
    if (pageCount <= 50) {
      console.log('📄 Page count <= 50, using regular processing');
      // This would fall back to regular processing
      // For now, we'll still use chunked processing but with smaller chunks
    }
    
    // Step 3: Split PDF into smaller chunks
    console.log('✂️ Step 3: Splitting PDF into chunks...');
    const { chunks, workdir: splitWorkdir } = await splitPdfBufferIntoChunks(pdfBuffer, pagesPerChunk);
    workdir = splitWorkdir;
    
    // Free memory after splitting
    optimizeMemory();
    
    console.log(`✅ PDF split into ${chunks.length} chunks`);
    
    // Step 4: Process each chunk sequentially with OCR
    console.log('🤖 Step 4: Processing chunks with OCR...');
    const chunkResults: Array<{ text: string; chunkIndex: number }> = [];
    
    for (let i = 0; i < chunks.length; i++) {
      const chunkPath = chunks[i];
      const chunkIndex = i + 1;
      
      console.log(`\n📄 Processing chunk ${chunkIndex}/${chunks.length}...`);
      
      try {
        // Read chunk file
        const chunkBuffer = await fs.readFile(chunkPath);
        console.log(`📊 Chunk ${chunkIndex} size: ${Math.round(chunkBuffer.length / 1024 / 1024)}MB`);
        
        // Check memory before OCR
        const memUsage = process.memoryUsage();
        const currentRssMB = Math.round(memUsage.rss / 1024 / 1024);
        console.log(`💾 Memory before OCR: ${currentRssMB}MB`);
        
        // Perform OCR on this chunk (single-threaded, low RAM)
        console.log(`🔍 Running OCR on chunk ${chunkIndex} (single-thread mode)...`);
        const ocrResult = await ocrPdfBuffer(chunkBuffer, ocrJobs);
        
        console.log(`✅ OCR completed for chunk ${chunkIndex}: ${ocrResult.text.length} characters`);
        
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
        console.log(`🗑️ Deleted chunk file: ${chunkPath}`);
        
        // Force garbage collection after each chunk
        optimizeMemory();
        
        const memAfterOCR = process.memoryUsage();
        const rssAfterMB = Math.round(memAfterOCR.rss / 1024 / 1024);
        console.log(`💾 Memory after OCR: ${rssAfterMB}MB`);
        
      } catch (chunkError) {
        console.error(`❌ Failed to process chunk ${chunkIndex}:`, chunkError);
        // Continue with other chunks even if one fails
        chunkResults.push({
          text: `[Error processing chunk ${chunkIndex}: ${chunkError}]`,
          chunkIndex
        });
      }
    }
    
    // Step 5: Combine all text
    console.log('\n📝 Step 5: Combining extracted text...');
    const combinedText = chunkResults
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
      .map(r => r.text)
      .join('\n\n');
    
    console.log(`✅ Total text extracted: ${combinedText.length} characters`);
    
    if (combinedText.length === 0) {
      throw new Error('No text extracted from any chunks');
    }
    
    // Step 6: Chunk the text for indexing
    console.log('✂️ Step 6: Chunking text for indexing...');
    const textChunks = chunkWithLegalStructure(combinedText, { chunkSize: 2000, overlap: 200 });
    console.log(`📦 Created ${textChunks.length} chunks for indexing`);
    
    // Step 7: Generate embeddings and index
    console.log('🧠 Step 7: Generating embeddings and indexing...');
    
    // Process embeddings in batches to avoid memory issues
    const EMBEDDING_BATCH_SIZE = 10;
    let indexedCount = 0;
    
    for (let i = 0; i < textChunks.length; i += EMBEDDING_BATCH_SIZE) {
      const batchEnd = Math.min(i + EMBEDDING_BATCH_SIZE, textChunks.length);
      const batch = textChunks.slice(i, batchEnd);
      
      console.log(`🔄 Processing embedding batch ${Math.floor(i / EMBEDDING_BATCH_SIZE) + 1}: chunks ${i + 1}-${batchEnd}`);
      
      try {
        // Generate embeddings for this batch
        const batchTexts = batch.map(c => c.text);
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
        
        console.log(`✅ Indexed batch: ${indexedCount}/${textChunks.length} chunks complete`);
        
        // Free memory after each batch
        optimizeMemory();
        
      } catch (batchError) {
        console.error(`❌ Failed to process batch ${Math.floor(i / EMBEDDING_BATCH_SIZE) + 1}:`, batchError);
        throw batchError;
      }
    }
    
    console.log(`✅ Successfully indexed ${indexedCount} chunks`);
    
    // Step 8: Cleanup
    console.log('🧹 Step 8: Cleaning up temp files...');
    if (workdir) {
      await fs.rm(workdir, { recursive: true, force: true });
    }
    if (inputFilePath) {
      await fs.unlink(inputFilePath);
    }
    
    console.log('🎉 Page-based PDF processing completed successfully!');
    
    return {
      success: true,
      totalChunks: textChunks.length,
      totalText: combinedText
    };
    
  } catch (error: any) {
    console.error('❌ Page-based PDF processing failed:', error);
    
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
