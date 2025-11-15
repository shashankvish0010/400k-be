// services/imageProcessor.ts - Process image files with GPT-4o vision
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import { chunkWithLegalStructure } from './chunkService';
import aiService from './aiService';
import { indexChunk } from './searchService';
import { v4 as uuidv4 } from 'uuid';
import { optimizeMemory } from '../utils/memoryUtils';

const run = promisify(execFile);

const BUCKET = process.env.AWS_S3_BUCKET as string;

/**
 * Convert unsupported image formats to JPEG for GPT-4o compatibility
 * GPT-4o supports: PNG, JPEG, GIF, WebP
 * We need to convert: TIFF, BMP, etc.
 */
async function convertImageToJpeg(inputPath: string, outputPath: string): Promise<void> {
  try {
    // Use ImageMagick to convert to JPEG
    await run('convert', [
      inputPath,
      '-quality', '85',  // Good quality, reasonable file size
      '-strip',          // Remove metadata to reduce file size
      outputPath
    ]);
    console.log(`✅ Converted image to JPEG: ${outputPath}`);
  } catch (error) {
    console.warn('⚠️ ImageMagick conversion failed, trying with different options:', error);
    try {
      // Fallback: try with different quality settings
      await run('convert', [
        inputPath,
        '-quality', '75',
        '-strip',
        '-compress', 'JPEG',
        outputPath
      ]);
      console.log(`✅ Converted image to JPEG (fallback): ${outputPath}`);
    } catch (fallbackError) {
      throw new Error(`Image conversion failed: ${fallbackError}`);
    }
  }
}

/**
 * Check if image format is supported by GPT-4o
 */
function isSupportedFormat(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const supportedFormats = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
  return supportedFormats.includes(ext);
}

interface ImageProcessingOptions {
  bucket?: string;
  key: string;
  itemId?: string;
  tenantId?: string;
  userId?: string;
}

interface ImageProcessingResult {
  success: boolean;
  totalChunks: number;
  insights: string;
  error?: string;
}

/**
 * Download an image file from S3 to /tmp directory
 */
async function downloadImageFromS3(bucket: string, key: string, outputPath: string): Promise<void> {
  console.log(`⬇️ Downloading image from S3: s3://${bucket}/${key}`);
  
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
      console.log(`✅ Image downloaded to: ${outputPath}`);
      resolve();
    });
  });
}

/**
 * Get image file extension and determine MIME type
 */
function getImageInfo(filePath: string): { extension: string; mimeType: string } {
  const extension = path.extname(filePath).toLowerCase();
  
  const mimeTypes: Record<string, string> = {
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png'
  };
  
  return {
    extension,
    mimeType: mimeTypes[extension] || 'image/jpeg'
  };
}

/**
 * Process an image file with GPT-4o vision analysis
 */
export async function processImageWithGPT4o(options: ImageProcessingOptions): Promise<ImageProcessingResult> {
  const {
    bucket = BUCKET,
    key,
    itemId,
    tenantId,
    userId
  } = options;
  
  console.log('🖼️ Processing image with GPT-4o:', key);
  
  let tempFilePath: string | null = null;
  
  try {
    // Step 1: Download image from S3 (cross-platform)
    const fileExtension = path.extname(key).toLowerCase();
    tempFilePath = path.join(os.tmpdir(), `image-${uuidv4()}${fileExtension}`);
    await downloadImageFromS3(bucket, key, tempFilePath);
    
    // Check file size
    const stats = await fs.stat(tempFilePath);
    const fileSizeMB = Math.round(stats.size / 1024 / 1024);
    console.log(`📊 Image size: ${fileSizeMB}MB`);
    
    // Step 2: Convert to supported format if needed
    let finalImagePath = tempFilePath;
    let finalMimeType = 'image/jpeg'; // Default to JPEG
    
    if (!isSupportedFormat(tempFilePath)) {
      console.log('🔄 Converting unsupported format to JPEG...');
      const jpegPath = path.join(os.tmpdir(), `image-${uuidv4()}_converted.jpg`);
      await convertImageToJpeg(tempFilePath, jpegPath);
      finalImagePath = jpegPath;
      finalMimeType = 'image/jpeg';
      
      // Clean up original file
      await fs.unlink(tempFilePath);
      tempFilePath = jpegPath; // Update for cleanup
    } else {
      // Get original mime type for supported formats
      const { mimeType } = getImageInfo(tempFilePath);
      finalMimeType = mimeType;
    }
    
    // Step 3: Read image file as base64
    const imageBuffer = await fs.readFile(finalImagePath);
    const base64Image = imageBuffer.toString('base64');
    
    // Step 3: Analyze image with GPT-4o vision
    console.log('🤖 Analyzing image with GPT-4o...');
    
    const insights = await aiService.analyzeImage({
      image: base64Image,
      mimeType: finalMimeType,
      prompt: `Analyze this image and provide detailed insights. Focus on:
1. Text content (if any) - extract all readable text
2. Visual elements - describe what you see
3. Document type - is this a scanned document, photo, diagram, etc.?
4. Key information - important details, numbers, dates, names
5. Context - what this image appears to be about

Provide a comprehensive analysis that would be useful for search and retrieval.`
    });
    
    console.log(`📝 GPT-4o analysis: ${insights.length} characters`);
    
    if (!insights || insights.trim().length === 0) {
      throw new Error('No insights generated from image analysis');
    }
    
    // Step 4: Chunk the insights for indexing
    console.log('✂️ Chunking insights for indexing...');
    const textChunks = chunkWithLegalStructure(insights, { chunkSize: 2000, overlap: 200 });
    console.log(`📦 Created ${textChunks.length} chunks for indexing`);
    
    // Step 5: Generate embeddings and index
    console.log('🧠 Generating embeddings and indexing...');
    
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
    
    // Step 6: Cleanup
    if (tempFilePath) {
      try {
        // Check if file exists before trying to delete
        await fs.access(tempFilePath);
        await fs.unlink(tempFilePath);
        console.log(`🗑️ Cleaned up temp file: ${tempFilePath}`);
      } catch (cleanupError: any) {
        if (cleanupError.code === 'ENOENT') {
          console.log(`ℹ️ Temp file already cleaned up: ${tempFilePath}`);
        } else {
          console.warn(`⚠️ Could not cleanup temp file ${tempFilePath}:`, cleanupError);
        }
      }
    }
    
    console.log('🎉 Image processing completed!');
    
    return {
      success: true,
      totalChunks: textChunks.length,
      insights: insights
    };
    
  } catch (error: any) {
    console.error('❌ Image processing failed:', error);
    
    // Cleanup on error
    if (tempFilePath) {
      try {
        // Check if file exists before trying to delete
        await fs.access(tempFilePath);
        await fs.unlink(tempFilePath);
        console.log(`🗑️ Cleaned up temp file on error: ${tempFilePath}`);
      } catch (cleanupError: any) {
        if (cleanupError.code === 'ENOENT') {
          console.log(`ℹ️ Temp file already cleaned up on error: ${tempFilePath}`);
        } else {
          console.warn(`⚠️ Could not cleanup temp file ${tempFilePath}:`, cleanupError);
        }
      }
    }
    
    return {
      success: false,
      totalChunks: 0,
      insights: '',
      error: error.message
    };
  }
}
