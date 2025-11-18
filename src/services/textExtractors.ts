export interface ExtractResult {
  text: string;
  pageCount?: number;
  extractionMethod?: 'native' | 'ocr';
  wordCount?: number;
}

// New approach: Use pdf-parse first, then OCR if word count < 100
import { ocrPdfBuffer } from '../utils/ocrmypdf';
import fs from 'node:fs/promises';
import { optimizeMemory } from '../utils/memoryUtils';

function getExt(fileName?: string) {
  const n = (fileName || '').toLowerCase();
  const i = n.lastIndexOf('.');
  return i >= 0 ? n.slice(i + 1) : '';
}

async function extractPdf(buffer: Buffer): Promise<ExtractResult> {
  console.log('📄 Starting new PDF extraction approach:', {
    bufferSize: buffer.length,
    bufferStart: buffer.subarray(0, 20).toString('hex')
  });
  
  // Variables for console suppression (declared outside try block)
  let originalWarn: typeof console.warn | undefined;
  let originalLog: typeof console.log | undefined;
  let originalError: typeof console.error | undefined;
  
  try {
    // Step 1: Try pdf-parse for "born-digital" text
    console.log('🔍 Attempting pdf-parse extraction...');
    let nativeText = '';
    let wordCount = 0;
    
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
      
      // Suppress pdf-parse warnings and errors during execution
      originalWarn = console.warn;
      originalLog = console.log;
      originalError = console.error;
      console.warn = () => {};
      console.log = () => {};
      console.error = (message?: any, ...optionalParams: any[]) => {
        // Suppress pdf-parse worker errors and FormatError messages
        const msgStr = String(message || '');
        if (msgStr.includes('pdf.worker.js') || 
            msgStr.includes('FormatError') || 
            msgStr.includes('Bad encoding') ||
            msgStr.includes('flate stream')) {
          return;
        }
        if (originalError) {
          originalError(message, ...optionalParams);
        }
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
      
      // Wrap Promise.race in try/catch to catch any errors
      let res: any;
      try {
        res = await Promise.race([parsePromise, timeoutPromise]);
      } catch (raceError: any) {
        // Restore console functions before throwing
        if (originalWarn) console.warn = originalWarn;
        if (originalLog) console.log = originalLog;
        if (originalError) console.error = originalError;
        throw raceError;
      }
      
      // Restore console functions after successful parsing
      if (originalWarn) console.warn = originalWarn;
      if (originalLog) console.log = originalLog;
      if (originalError) console.error = originalError;
      
      nativeText = String(res?.text || '');
      const words = nativeText.trim().split(/\s+/).filter((word: string) => word.length > 0);
      wordCount = words.length;
      
      console.log('📊 Pdf-parse results:', {
        textLength: nativeText.length,
        wordCount,
        pageCount: res?.numpages || 0,
        textPreview: nativeText.substring(0, 200) + '...'
      });
      
      // Step 2: If word count >= 100, use pdf-parse result
      if (wordCount >= 100) {
        console.log('✅ Sufficient text found with pdf-parse, using result');
        return { 
          text: nativeText, 
          extractionMethod: 'native',
          wordCount,
          pageCount: res?.numpages || 0
        };
      }
    } catch (pdfParseError: any) {
      // Restore console functions in case of error
      if (originalWarn) console.warn = originalWarn;
      if (originalLog) console.log = originalLog;
      if (originalError) console.error = originalError;
      
      const errorMsg = pdfParseError?.message || String(pdfParseError);
      
      // Use general corrupted PDF detection
      const { isCorruptedPdfError } = await import('../utils/pdfErrorHandler');
      if (isCorruptedPdfError(pdfParseError)) {
        console.warn('⚠️ pdf-parse encountered corrupted PDF structure, falling back to OCR:', errorMsg.substring(0, 200));
      } else {
        console.warn('⚠️ pdf-parse failed, falling back to OCR:', errorMsg.substring(0, 200));
      }
    }
    
    // Step 3: Check file size before OCR
    const MAX_OCR_FILE_SIZE = 10 * 1024 * 1024; // 10MB limit
    
    if (buffer.length > MAX_OCR_FILE_SIZE) {
      const fileSizeMB = Math.round(buffer.length / 1024 / 1024);
      console.log(`⚠️ File too large for OCR (${fileSizeMB}MB > 10MB), returning native text`);
      return {
        text: nativeText || `Document too large for OCR processing (${fileSizeMB}MB). Please use a text-based PDF or smaller file.`,
        extractionMethod: 'native',
        wordCount,
        pageCount: 0
      };
    }
    
    // Step 4: If word count < 100 and file <= 10MB, perform page-by-page OCR
    console.log(`🤖 ${wordCount > 0 ? `Low word count (${wordCount} < 100)` : 'pdf-parse failed'}, performing page-by-page OCR...`);
    
    // Add timeout wrapper for OCR processing
    const ocrPromise = import('../utils/ocrmypdf').then(m => m.ocrPdfBufferPageByPage(buffer));
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error('OCR processing timeout after 25 seconds')), 25000)
    );
    
    const ocrResult = await Promise.race([ocrPromise, timeoutPromise]) as any;
    
    // Clean up OCR temp directory
    try {
      await fs.rm(ocrResult.workdir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn('⚠️ Could not cleanup OCR temp directory:', cleanupError);
    }

    // Optimize memory after OCR processing
    optimizeMemory();
    
    const ocrWords = ocrResult.text.trim().split(/\s+/).filter((word: string) => word.length > 0);
    
    console.log('✅ OCR extraction completed:', {
      textLength: ocrResult.text.length,
      wordCount: ocrWords.length,
      textPreview: ocrResult.text.substring(0, 200) + '...'
    });
    
    return { 
      text: ocrResult.text, 
      extractionMethod: 'ocr',
      wordCount: ocrWords.length 
    };
    
  } catch (error) {
    console.error('❌ PDF extraction failed:', {
      error: error instanceof Error ? error.message : String(error),
      bufferSize: buffer.length
    });
    return { text: '', extractionMethod: 'native', wordCount: 0 };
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
      console.warn('⚠️ Excel file has no sheets');
      return { text: '' };
    }
    
    for (const name of wb.SheetNames) {
      const sheet = wb.Sheets[name];
      if (!sheet) {
        console.warn(`⚠️ Sheet "${name}" not found`);
        continue;
      }
      
      // Convert sheet to CSV format for readable text extraction
      const csv = XLSX.utils.sheet_to_csv(sheet);
      if (csv && csv.trim()) {
        text += `\n\n# Sheet: ${name}\n${csv}`;
      }
    }
    
    const extractedText = text.trim();
    console.log(`✅ Excel extraction completed: ${extractedText.length} characters from ${wb.SheetNames.length} sheet(s)`);
    
    return { text: extractedText };
  } catch (error: any) {
    console.error('❌ Excel extraction failed:', error.message || error);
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


// For image text extraction, use GPT-4o vision model instead of OCR
// This function uses GPT vision to extract text from images
async function extractWithGPTVision(buffer: Buffer, contentType?: string): Promise<ExtractResult> {
  try {
    console.log('🤖 Starting GPT-4o vision extraction for images...');
    console.log(`📊 Image buffer size: ${buffer.length} bytes, content type: ${contentType || 'unknown'}`);
    
    // Import aiService
    const aiService = (await import('./aiService')).default;
    
    // Convert buffer to base64
    const base64Image = buffer.toString('base64');
    
    // Determine mime type from contentType or default to jpeg
    const mimeType = contentType || 'image/jpeg';
    
    // Use GPT-4o vision to extract text from the image
    const prompt = `Extract all text from this image. Include:
1. All readable text content (preserve formatting, line breaks, and structure)
2. Headers, footers, and page numbers if present
3. Tables, lists, and structured data
4. Any visible metadata or annotations

Provide the text exactly as it appears, maintaining the document structure. If there are multiple columns, preserve the column layout. If the image contains no text, respond with an empty string.`;

    console.log('🔍 Analyzing image with GPT-4o vision...');
    const startTime = Date.now();
    
    const extractedText = await aiService.analyzeImage({
      image: base64Image,
      mimeType: mimeType,
      prompt: prompt,
      model: 'gpt-4o',
      temperature: 0.1,
      maxTokens: 4000
    });
    
    const processingTime = Date.now() - startTime;

    // Optimize memory after processing
    optimizeMemory();

    const words = extractedText.trim().split(/\s+/).filter((word: string) => word.length > 0);
    
    console.log('✅ GPT-4o vision extraction completed:', {
      textLength: extractedText.length,
      wordCount: words.length,
      processingTimeMs: processingTime,
      textPreview: extractedText.substring(0, 200) + (extractedText.length > 200 ? '...' : '')
    });

    return {
      text: extractedText.trim(),
      extractionMethod: 'ocr', // Keep 'ocr' for compatibility, though it's actually vision
      wordCount: words.length
    };
  } catch (error: any) {
    console.error('❌ GPT-4o vision extraction failed:', {
      error: error.message,
      stack: error.stack,
      bufferSize: buffer.length
    });
    // Return empty text instead of throwing - this prevents fallback to UTF-8
    // The caller will handle empty text appropriately
    return { text: '', extractionMethod: 'ocr', wordCount: 0 };
  }
}

export async function extractText(buffer: Buffer, contentType: string, fileName?: string): Promise<ExtractResult> {
  const ext = getExt(fileName);
  const type = (contentType || '').toLowerCase();

  console.log('🔍 Text extraction started:', {
    fileName,
    contentType,
    extension: ext,
    bufferSize: buffer.length,
    detectedType: type
  });

  // Debug: Log the actual content type being used for PDF processing
  if (type === 'application/pdf' || ext === 'pdf') {
    console.log('📄 PDF processing - content type:', contentType, 'detected type:', type);
  }

  // Plain text and calendars
  if (type.startsWith('text/') || ext === 'txt' || type === 'text/calendar' || ext === 'ics') {
    console.log('📝 Using plain text extraction');
    return { text: buffer.toString('utf8') };
  }

  // PDF - New simple approach: pdf-parse first, then OCR if word count < 100
  if (type === 'application/pdf' || ext === 'pdf' || contentType?.includes('pdf')) {
    console.log('📄 Starting PDF extraction with new approach');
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
    console.log('📊 Processing Excel file (.xls or .xlsx)');
    const r = await extractXlsx(buffer);
    if (r.text) {
      console.log(`✅ Excel extraction successful: ${r.text.length} characters`);
      return r;
    } else {
      console.warn('⚠️ Excel extraction returned no text');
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

  // Images via GPT-4o vision - ALWAYS use vision model, never fall back to UTF-8
  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'jpe', 'tiff', 'tif', 'bmp', 'gif', 'webp'].includes(ext)) {
    console.log('🖼️ Processing image file with GPT-4o vision (required for all images)');
    const r = await extractWithGPTVision(buffer, contentType);
    if (r.text && r.text.trim().length > 0) {
      console.log('✅ Image vision extraction successful:', r.text.length, 'characters extracted');
      return r;
    } else {
      // Vision returned empty text - this is acceptable (image might have no text)
      // But we should NOT fall back to UTF-8 which would give gibberish
      console.log('⚠️ Image vision extraction completed but returned no text (image may contain no readable text)');
      return { text: '', extractionMethod: 'ocr', wordCount: 0 };
    }
  }

  // Fallback: best-effort UTF-8 decode (ONLY for non-image files)
  console.log('⚠️ Using fallback UTF-8 extraction (this usually means extraction failed)');
  const fallbackText = buffer.toString('utf8');
  console.log('📝 Fallback extraction result:', {
    textLength: fallbackText.length,
    textPreview: fallbackText.substring(0, 200) + '...',
    containsBinaryData: /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\xFF]/.test(fallbackText.substring(0, 100))
  });
  return { text: fallbackText };
}
