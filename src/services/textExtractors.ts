export interface ExtractResult {
  text: string;
  pageCount?: number;
  extractionMethod?: 'native' | 'ocr';
  wordCount?: number;
  pages?: Array<{ page_number: number; text: string }>;
}

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { optimizeMemory } from '../utils/memoryUtils';
import { v4 as uuidv4 } from 'uuid';
import { ocrPdf, ocrImage, ocrPdfFull } from './ocrApiService';
import { ocrJobTracker } from './ocrJobTracker';
import logger from '../utils/logger';

const run = promisify(execFile);

const OCR_MAX_CONCURRENT_JOBS = parseInt(process.env.OCR_MAX_CONCURRENT_JOBS || '7');
const OCR_MAX_DISK_USAGE_MB = parseInt(process.env.OCR_MAX_DISK_USAGE_MB || '300');

function getExt(fileName?: string) {
  const n = (fileName || '').toLowerCase();
  const i = n.lastIndexOf('.');
  return i >= 0 ? n.slice(i + 1) : '';
}

async function extractPdf(buffer: Buffer, s3Key?: string): Promise<ExtractResult> {
  logger.info('📄 Starting PDF extraction with OCR API:', {
    bufferSize: buffer.length,
    bufferSizeMB: Math.round(buffer.length / 1024 / 1024)
  });
  
  // Validate PDF buffer
  if (!buffer || buffer.length === 0) {
    throw new Error('PDF buffer is empty or null');
  }
  
  // Check if buffer starts with PDF header
  const pdfHeader = buffer.subarray(0, 4).toString();
  if (pdfHeader !== '%PDF') {
    throw new Error('Invalid PDF header - buffer may be corrupted');
  }
  
  // Check disk space and concurrent job limits before processing
  const fileSizeBytes = buffer.length;
  if (!ocrJobTracker.canAddJob(fileSizeBytes, OCR_MAX_CONCURRENT_JOBS, OCR_MAX_DISK_USAGE_MB)) {
    throw new Error(`Cannot process PDF: disk space or concurrent job limit exceeded`);
  }
  
  let tempFilePath: string | null = null;
  
  try {
    // Write buffer to temp file
    tempFilePath = path.join(os.tmpdir(), `pdf-${uuidv4()}.pdf`);
    await fs.writeFile(tempFilePath, buffer);
    logger.info(`💾 Written PDF to temp file: ${tempFilePath} (${Math.round(fileSizeBytes / 1024 / 1024)}MB)`);
    
    // Call OCR API (file will be deleted inside ocrPdfFull after upload)
    logger.info('📤 Sending PDF to OCR API for structured extraction...');
    const ocrResult = await ocrPdfFull(tempFilePath);
    tempFilePath = null; // File already deleted
    
    // Optimize memory after processing
    optimizeMemory();
    
    const extractedText = ocrResult.pages
      .sort((a, b) => a.page_number - b.page_number)
      .map(p => p.text)
      .join('\n\n');

    const words = extractedText.trim().split(/\s+/).filter((word: string) => word.length > 0);
    const wordCount = words.length;
    
    logger.info('✅ PDF OCR extraction completed:', {
      textLength: extractedText.length,
      pageCount: ocrResult.pages.length,
      wordCount
    });
    
    return {
      text: extractedText,
      extractionMethod: 'ocr',
      wordCount,
      pages: ocrResult.pages,
      pageCount: ocrResult.pages.length
    };
    
  } catch (error: any) {
    // Clean up temp file on error
    if (tempFilePath) {
      try {
        await fs.unlink(tempFilePath);
      } catch (cleanupError) {
        logger.warn('⚠️ Could not cleanup temp PDF file on error:', cleanupError);
      }
    }
    
    logger.error('❌ PDF extraction failed:', {
      error: error.message || String(error),
      bufferSize: buffer.length
    });
    
    throw error; // Re-throw to allow retry
  }
}


async function extractDocx(buffer: Buffer): Promise<ExtractResult> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mammoth = require('mammoth');
    const res = await mammoth.extractRawText({ buffer });
    return { text: String(res.value || '') };
  } catch {
    return { text: '' };
  }
}

async function extractXlsx(buffer: Buffer): Promise<ExtractResult> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const XLSX = require('xlsx');
    // XLSX library can handle both .xls and .xlsx formats
    const wb = XLSX.read(buffer, { type: 'buffer' });
    let text = '';
    
    if (!wb.SheetNames || wb.SheetNames.length === 0) {
      logger.warn('⚠️ Excel file has no sheets');
      return { text: '' };
    }
    
    for (const name of wb.SheetNames) {
      const sheet = wb.Sheets[name];
      if (!sheet) {
        logger.warn(`⚠️ Sheet "${name}" not found`);
        continue;
      }
      
      // Convert sheet to CSV format for readable text extraction
      const csv = XLSX.utils.sheet_to_csv(sheet);
      if (csv && csv.trim()) {
        text += `\n\n# Sheet: ${name}\n${csv}`;
      }
    }
    
    const extractedText = text.trim();
    logger.info(`✅ Excel extraction completed: ${extractedText.length} characters from ${wb.SheetNames.length} sheet(s)`);
    
    return { text: extractedText };
  } catch (error: any) {
    logger.error('❌ Excel extraction failed:', error.message || error);
    return { text: '' };
  }
}

async function extractHtml(buffer: Buffer): Promise<ExtractResult> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cheerio = require('cheerio');
    const $ = cheerio.load(buffer.toString('utf8'));
    const text = $('body').text().replace(/\s+/g, ' ').trim();
    return { text };
  } catch {
    return { text: buffer.toString('utf8') };
  }
}

async function extractCsv(buffer: Buffer): Promise<ExtractResult> {
  return { text: buffer.toString('utf8') };
}

async function extractMarkdown(buffer: Buffer): Promise<ExtractResult> {
  return { text: buffer.toString('utf8') };
}

async function extractJson(buffer: Buffer): Promise<ExtractResult> {
  try {
    const obj = JSON.parse(buffer.toString('utf8'));
    return { text: JSON.stringify(obj, null, 2) };
  } catch {
    return { text: buffer.toString('utf8') };
  }
}


/**
 * Check if image format is supported by GPT-4o vision API
 * GPT-4o supports: PNG, JPEG, GIF, WebP
 */
function isSupportedImageFormat(contentType?: string, fileName?: string): boolean {
  if (!contentType && !fileName) return false;
  
  const type = (contentType || '').toLowerCase();
  const ext = fileName ? path.extname(fileName).toLowerCase() : '';
  
  const supportedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'];
  const supportedExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
  
  return supportedTypes.includes(type) || supportedExts.includes(ext);
}

/**
 * Convert image buffer to JPEG format
 * Tries sharp (Node.js library) first, then falls back to ImageMagick
 */
export async function convertImageBufferToJpeg(inputBuffer: Buffer, outputPath: string): Promise<void> {
  // Try sharp first (pure Node.js, no external dependencies)
  try {
    // Dynamic import to avoid errors if sharp is not installed
    const sharp = await import('sharp').catch(() => null);
    
    if (sharp && sharp.default) {
      logger.info('🔄 Using sharp library for image conversion...');
      await sharp.default(inputBuffer)
        .jpeg({ quality: 85, mozjpeg: true })
        .toFile(outputPath);
      logger.info(`✅ Converted image to JPEG using sharp: ${outputPath}`);
      return;
    }
  } catch (sharpError: any) {
    logger.info('⚠️ Sharp library not available, falling back to ImageMagick...');
  }
  
  // Fallback to ImageMagick
  const tempInputPath = path.join(os.tmpdir(), `image-input-${uuidv4()}.tmp`);
  let tempFileWritten = false;
  
  try {
    // Write buffer to temp file first
    await fs.writeFile(tempInputPath, inputBuffer);
    tempFileWritten = true;
    
    const isWindows = process.platform === 'win32';
    
    // Try ImageMagick 7+ first (magick command), then fall back to ImageMagick 6 (convert)
    const commandsToTry = isWindows 
      ? ['magick', 'convert']  // On Windows, try magick first, then convert
      : ['convert', 'magick'];  // On Linux/Mac, try convert first, then magick
    
    // Build command arguments
    const args = [
      tempInputPath,
      '-quality', '85',
      '-strip',
      outputPath
    ];
    
    let lastError: any = null;
    let conversionSucceeded = false;
    
    // Try each command until one works
    for (const cmd of commandsToTry) {
      try {
        logger.info(`🔄 Trying ImageMagick conversion with command: ${cmd}`);
        await run(cmd, args);
        logger.info(`✅ Converted image to JPEG using ${cmd}: ${outputPath}`);
        conversionSucceeded = true;
        break;
      } catch (cmdError: any) {
        lastError = cmdError;
        // Check if it's the Windows convert command (not ImageMagick)
        if (isWindows && cmd === 'convert' && cmdError.message?.includes('Invalid Parameter')) {
          logger.warn(`⚠️ Command '${cmd}' is the Windows system command, not ImageMagick. Skipping...`);
          continue;
        }
        logger.warn(`⚠️ Command '${cmd}' failed:`, cmdError.message?.substring(0, 100));
        // Continue to next command
      }
    }
    
    if (!conversionSucceeded) {
      // Try fallback with lower quality
      logger.info('🔄 Trying fallback conversion with lower quality...');
      const fallbackArgs = [
        tempInputPath,
        '-quality', '75',
        '-strip',
        '-compress', 'JPEG',
        outputPath
      ];
      
      for (const cmd of commandsToTry) {
        try {
          // Skip Windows convert command in fallback too
          if (isWindows && cmd === 'convert') {
            continue;
          }
          await run(cmd, fallbackArgs);
          logger.info(`✅ Converted image to JPEG using ${cmd} (fallback): ${outputPath}`);
          conversionSucceeded = true;
          break;
        } catch (fallbackError: any) {
          lastError = fallbackError;
          // Continue to next command
        }
      }
    }
    
    if (!conversionSucceeded) {
      throw new Error(
        `Image conversion failed. Neither sharp nor ImageMagick is available.\n` +
        `Please install one of the following:\n` +
        `  1. npm install sharp (recommended - pure Node.js, no external dependencies)\n` +
        `  2. ImageMagick (https://imagemagick.org/) - add to system PATH\n` +
        `Last error: ${lastError?.message || 'Unknown error'}`
      );
    }
    
  } finally {
    // Clean up temp input file
    if (tempFileWritten) {
      try {
        await fs.unlink(tempInputPath);
      } catch (cleanupError) {
        logger.warn('⚠️ Could not cleanup temp input file:', cleanupError);
      }
    }
  }
}

// For image text extraction, use OCR API first, fallback to GPT-4o vision if OCR fails
async function extractWithGPTVision(buffer: Buffer, contentType?: string, fileName?: string, s3Key?: string): Promise<ExtractResult> {
  logger.info('🖼️ Starting image extraction with OCR API (primary method):', {
    bufferSize: buffer.length,
    bufferSizeMB: Math.round(buffer.length / 1024 / 1024),
    contentType: contentType || 'unknown',
    fileName: fileName || 'unknown'
  });
  
  // Check disk space and concurrent job limits before processing
  const fileSizeBytes = buffer.length;
  if (!ocrJobTracker.canAddJob(fileSizeBytes, OCR_MAX_CONCURRENT_JOBS, OCR_MAX_DISK_USAGE_MB)) {
    logger.warn('⚠️ OCR API limits exceeded, falling back to GPT-4 Vision');
    return await extractWithGPT4VisionFallback(buffer, contentType);
  }
  
  let tempImagePath: string | null = null;
  
  try {
    // Determine file extension from content type or filename
    let extension = 'jpg';
    if (contentType) {
      if (contentType.includes('png')) extension = 'png';
      else if (contentType.includes('gif')) extension = 'gif';
      else if (contentType.includes('webp')) extension = 'webp';
      else if (contentType.includes('tiff') || contentType.includes('tif')) extension = 'tiff';
    } else if (fileName) {
      const ext = path.extname(fileName).toLowerCase().slice(1);
      if (ext) extension = ext;
    }
    
    // Write buffer to temp file
    tempImagePath = path.join(os.tmpdir(), `image-${uuidv4()}.${extension}`);
    await fs.writeFile(tempImagePath, buffer);
    logger.info(`💾 Written image to temp file: ${tempImagePath} (${Math.round(fileSizeBytes / 1024 / 1024)}MB)`);
    
    // Try OCR API first (primary method)
    logger.info('📤 Sending image to OCR API...');
    const extractedText = await ocrImage(tempImagePath);
    tempImagePath = null; // File already deleted by ocrImage
    
    // Optimize memory after processing
    optimizeMemory();

    const words = extractedText.trim().split(/\s+/).filter((word: string) => word.length > 0);
    
    logger.info('✅ Image OCR extraction completed:', {
      textLength: extractedText.length,
      wordCount: words.length,
      textPreview: extractedText.substring(0, 200) + (extractedText.length > 200 ? '...' : '')
    });

    return {
      text: extractedText.trim(),
      extractionMethod: 'ocr',
      wordCount: words.length
    };
  } catch (ocrError: any) {
    // Clean up temp file on error
    if (tempImagePath) {
      try {
        await fs.unlink(tempImagePath);
      } catch (cleanupError) {
        logger.warn('⚠️ Could not cleanup temp image file on error:', cleanupError);
      }
    }
    
    logger.warn('⚠️ OCR API extraction failed, falling back to GPT-4 Vision:', {
      error: ocrError.message || String(ocrError),
      bufferSize: buffer.length
    });
    
    // Fallback to GPT-4 Vision
    try {
      return await extractWithGPT4VisionFallback(buffer, contentType);
    } catch (gpt4Error: any) {
      logger.error('❌ Both OCR API and GPT-4 Vision failed:', {
        ocrError: ocrError.message || String(ocrError),
        gpt4Error: gpt4Error.message || String(gpt4Error)
      });
      throw new Error(`Image extraction failed: OCR API error: ${ocrError.message}, GPT-4 Vision error: ${gpt4Error.message}`);
    }
  }
}

// Fallback: Use GPT-4o vision to extract text from image when OCR API fails
async function extractWithGPT4VisionFallback(buffer: Buffer, contentType?: string): Promise<ExtractResult> {
  logger.info('🤖 Using GPT-4 Vision fallback for image extraction');
  
  try {
    const aiService = (await import('./aiService')).default;
    
    // Convert buffer to base64
    const base64Image = buffer.toString('base64');
    
    // Determine mime type
    let mimeType = 'image/jpeg';
    if (contentType) {
      mimeType = contentType;
    }
    
    // Use a prompt optimized for text extraction
    const extractionPrompt = 'Extract all text from this image. Preserve the structure, formatting, and layout as much as possible. If there is no text, return an empty string.';
    
    // Analyze with GPT-4o vision
    const extractedText = await aiService.analyzeImage({
      image: base64Image,
      mimeType: mimeType,
      prompt: extractionPrompt,
      model: 'gpt-4o',
      temperature: 0.1,
      maxTokens: 4000
    });
    
    const words = extractedText.trim().split(/\s+/).filter((word: string) => word.length > 0);
    
    logger.info('✅ GPT-4 Vision extraction completed:', {
      textLength: extractedText.length,
      wordCount: words.length
    });
    
    return {
      text: extractedText.trim(),
      extractionMethod: 'ocr', // Keep as 'ocr' for consistency
      wordCount: words.length
    };
  } catch (error: any) {
    logger.error('❌ GPT-4 Vision extraction failed:', error.message || String(error));
    throw error;
  }
}

export async function extractText(buffer: Buffer, contentType: string, fileName?: string): Promise<ExtractResult> {
  const ext = getExt(fileName);
  const type = (contentType || '').toLowerCase();

  logger.info('🔍 Text extraction started:', {
    fileName,
    contentType,
    extension: ext,
    bufferSize: buffer.length,
    detectedType: type
  });

  // Debug: Log the actual content type being used for PDF processing
  if (type === 'application/pdf' || ext === 'pdf') {
    logger.info('📄 PDF processing - content type:', contentType, 'detected type:', type);
  }

  // Plain text and calendars
  if (type.startsWith('text/') || ext === 'txt' || type === 'text/calendar' || ext === 'ics') {
    logger.info('📝 Using plain text extraction');
    return { text: buffer.toString('utf8') };
  }

  // PDF - New simple approach: pdf-parse first, then OCR if word count < 100
  if (type === 'application/pdf' || ext === 'pdf' || contentType?.includes('pdf')) {
    logger.info('📄 Starting PDF extraction with new approach');
    return await extractPdf(buffer);
  }

  // DOCX
  if (type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx') {
    const r = await extractDocx(buffer);
    if (r.text) return r;
  }

  // Excel files (.xls and .xlsx) - XLSX library handles both formats
  if (
    type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || 
    type === 'application/vnd.ms-excel' ||
    ext === 'xlsx' || 
    ext === 'xls'
  ) {
    logger.info('📊 Processing Excel file (.xls or .xlsx)');
    const r = await extractXlsx(buffer);
    if (r.text) {
      logger.info(`✅ Excel extraction successful: ${r.text.length} characters`);
      return r;
    } else {
      logger.warn('⚠️ Excel extraction returned no text');
    }
  }

  // HTML
  if (type === 'text/html' || ext === 'html' || ext === 'htm') {
    return extractHtml(buffer);
  }

  // CSV / TSV
  if (type === 'text/csv' || ext === 'csv' || ext === 'tsv') {
    return extractCsv(buffer);
  }

  // Markdown
  if (ext === 'md' || type === 'text/markdown') {
    return extractMarkdown(buffer);
  }

  // JSON
  if (ext === 'json' || type === 'application/json') {
    return extractJson(buffer);
  }

  // Images: Try OCR API first, fallback to GPT-4o vision if OCR fails, never fall back to UTF-8
  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'jpe', 'tiff', 'tif', 'bmp', 'gif', 'webp'].includes(ext)) {
    logger.info('🖼️ Processing image file (OCR API primary, GPT-4 Vision fallback)');
    const r = await extractWithGPTVision(buffer, contentType, fileName);
    if (r.text && r.text.trim().length > 0) {
      logger.info('✅ Image extraction successful:', r.text.length, 'characters extracted');
      return r;
    } else {
      // Extraction returned empty text - this is acceptable (image might have no text)
      // But we should NOT fall back to UTF-8 which would give gibberish
      logger.info('⚠️ Image extraction completed but returned no text (image may contain no readable text)');
      return { text: '', extractionMethod: 'ocr', wordCount: 0 };
    }
  }

  // Fallback: best-effort UTF-8 decode (ONLY for non-image files)
  logger.info('⚠️ Using fallback UTF-8 extraction (this usually means extraction failed)');
  const fallbackText = buffer.toString('utf8');
  logger.info('📝 Fallback extraction result:', {
    textLength: fallbackText.length,
    textPreview: fallbackText.substring(0, 200) + '...',
    containsBinaryData: /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\xFF]/.test(fallbackText.substring(0, 100))
  });
  return { text: fallbackText };
}
