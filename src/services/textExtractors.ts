export interface ExtractResult {
  text: string;
  pageCount?: number;
  extractionMethod?: 'native' | 'ocr';
  textDensity?: number; // characters per page
}

// Standalone function to rasterize PDF using Poppler
export async function rasterizeWithPoppler(inPdf: string, outDir: string) {
  const { run } = require('../utils/cmd');
  const { promises: fs } = require('node:fs');
  const path = require('node:path');
  
  await fs.mkdir(outDir, { recursive: true });
  // 300 DPI to balance speed/accuracy; adjust as needed
  await run('pdftoppm', ['-png', '-r', '300', inPdf, path.join(outDir, 'page')]);
  // pages will be page-1.png, page-2.png, ...
}

// Standalone OCR function using Node's execFile (can be used independently)
export async function ocrPdf(inputPath: string): Promise<Buffer> {
  const { promises: fs } = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  
  // Import cmd utility
  const { run } = require('../utils/cmd');

  const outPath = path.join(os.tmpdir(), `ocr-${Date.now()}.pdf`);

  // Avoid thread oversubscription: 1 thread per Tesseract, parallelized by pages.
  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };

  try {
    await run('ocrmypdf', [
      '--skip-text',      // don't OCR pages that already have text
      '--optimize', '1',  // light optimization (keeps it fast)
      '--jobs', '4',      // parallel pages (tune to your CPU)
      inputPath,
      outPath
    ], { 
      env
    });

    const buf = await fs.readFile(outPath);
    
    // Cleanup output file
    try {
      await fs.unlink(outPath);
    } catch (cleanupError) {
      console.warn('⚠️ Could not cleanup OCR output file:', cleanupError);
    }
    
    return buf;
  } catch (error) {
    // Cleanup output file on error
    try {
      await fs.unlink(outPath);
    } catch (cleanupError) {
      // Ignore cleanup errors
    }
    throw error;
  }
}

// Configuration for hybrid text extraction
const HYBRID_EXTRACTION_ENABLED = true; // Enable hybrid native text + OCR approach
const MIN_TEXT_DENSITY_THRESHOLD = 100; // Min characters per page before triggering OCR
const OCR_FALLBACK_ENABLED = true; // Allow OCR fallback when native text is insufficient

function getExt(fileName?: string) {
  const n = (fileName || '').toLowerCase();
  const i = n.lastIndexOf('.');
  return i >= 0 ? n.slice(i + 1) : '';
}

async function extractPdf(buffer: Buffer): Promise<ExtractResult> {
  console.log('📄 Attempting PDF extraction:', {
    bufferSize: buffer.length,
    bufferStart: buffer.subarray(0, 20).toString('hex')
  });
  
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pdfParse = require('pdf-parse');
    const res = await pdfParse(buffer);
    const extractedText = String(res.text || '');
    const pageCount = Number(res.numpages || 0);
    
    console.log('✅ PDF extraction successful:', {
      textLength: extractedText.length,
      pageCount,
      textPreview: extractedText.substring(0, 200) + '...'
    });
    
    return { text: extractedText, pageCount };
  } catch (error) {
    console.error('❌ PDF extraction failed:', {
      error: error instanceof Error ? error.message : String(error),
      bufferSize: buffer.length
    });
    return { text: '' };
  }
}

// Analyze if text content is sufficient or if OCR is needed
function analyzeTextDensity(text: string, pageCount: number): { needsOcr: boolean; density: number; reason: string } {
  const density = pageCount > 0 ? text.length / pageCount : 0;

  // Clean text for better analysis (remove excessive whitespace)
  const cleanedText = text.replace(/\s+/g, ' ').trim();
  const words = cleanedText.split(/\s+/).filter(word => word.length > 0);

  console.log('📊 Text density analysis:', {
    totalChars: text.length,
    cleanedChars: cleanedText.length,
    wordCount: words.length,
    pageCount,
    charsPerPage: Math.round(density),
    wordsPerPage: Math.round(words.length / Math.max(1, pageCount))
  });

  // Determine if OCR is needed
  if (density < MIN_TEXT_DENSITY_THRESHOLD) {
    return {
      needsOcr: true,
      density,
      reason: `Low text density (${Math.round(density)} chars/page < ${MIN_TEXT_DENSITY_THRESHOLD} threshold)`
    };
  }

  // Additional check: if very few words per page, likely scanned
  const wordsPerPage = words.length / Math.max(1, pageCount);
  if (wordsPerPage < 20) { // Less than ~20 words per page suggests scanned content
    return {
      needsOcr: true,
      density,
      reason: `Low word count (${Math.round(wordsPerPage)} words/page suggests scanned document)`
    };
  }

  return {
    needsOcr: false,
    density,
    reason: `Sufficient text density (${Math.round(density)} chars/page, ${Math.round(wordsPerPage)} words/page)`
  };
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
    const wb = XLSX.read(buffer, { type: 'buffer' });
    let text = '';
    for (const name of wb.SheetNames) {
      const sheet = wb.Sheets[name];
      const csv = XLSX.utils.sheet_to_csv(sheet);
      if (csv && csv.trim()) text += `\n\n# ${name}\n${csv}`;
    }
    return { text: text.trim() };
  } catch {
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

// Fallback OCR method using Poppler + tesseract.js when ocrmypdf is not available
async function extractPdfWithFallbackOcr(buffer: Buffer): Promise<ExtractResult> {
  const { promises: fs } = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  let tempDir: string | null = null;
  let worker: any = null;
  
  try {
    console.log('🤖 Starting fallback PDF OCR with Poppler + tesseract.js...');
    
    // Import cmd utility for Poppler commands
    const { run } = require('../utils/cmd');
    const { createWorker } = require('tesseract.js');

    // Create a unique temporary directory
    tempDir = path.join(os.tmpdir(), `pdf_fallback_ocr_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`);
    console.log('📁 Creating temporary directory:', tempDir);
    
    await fs.mkdir(tempDir, { recursive: true });
    console.log('✅ Temporary directory created successfully');

    // Write PDF buffer to temporary file
    const inputPdfPath = path.join(tempDir, 'input.pdf');
    await fs.writeFile(inputPdfPath, buffer);
    
    console.log('📄 PDF buffer info:', {
      size: buffer.length,
      firstBytes: buffer.subarray(0, 10).toString('hex'),
      isPdf: buffer.subarray(0, 4).toString() === '%PDF'
    });

    // Convert PDF to images using Poppler's pdftoppm
    console.log('🖼️ Converting PDF to images with Poppler pdftoppm...');
    const startTime = Date.now();
    
    try {
      await run('pdftoppm', [
        '-png',           // PNG format
        '-r', '300',      // 300 DPI to balance speed/accuracy
        inputPdfPath,
        path.join(tempDir, 'page')
      ]);
      
      const conversionTime = Date.now() - startTime;
      console.log(`✅ PDF conversion completed with Poppler: ${conversionTime}ms`);

      // Find all generated page images
      const files = await fs.readdir(tempDir);
      const pageImages = files
        .filter((file: string) => file.startsWith('page-') && file.endsWith('.png'))
        .sort((a: string, b: string) => {
          const aNum = parseInt(a.match(/page-(\d+)\.png/)?.[1] || '0');
          const bNum = parseInt(b.match(/page-(\d+)\.png/)?.[1] || '0');
          return aNum - bNum;
        });
      
      console.log(`📄 Found ${pageImages.length} page images:`, pageImages);

      if (pageImages.length === 0) {
        console.log('⚠️ No pages converted from PDF');
        return { text: '', extractionMethod: 'ocr' };
      }

      // Initialize Tesseract worker
      console.log('🤖 Initializing Tesseract.js worker (fallback)...');
      worker = await createWorker('eng', 1, {
        logger: (m: any) => {
          if (m.status === 'recognizing text') {
            console.log(`🔄 OCR Progress: ${Math.round(m.progress * 100)}%`);
          }
        }
      });

      // Process each page with OCR
      let allText = '';
      let successfulPages = 0;
      
      for (let i = 0; i < pageImages.length; i++) {
        const imagePath = path.join(tempDir, pageImages[i]);
        console.log(`🔄 Processing page ${i + 1}/${pageImages.length}: ${pageImages[i]}`);
        
        try {
          const { data: { text } } = await worker.recognize(imagePath);
          if (text && text.trim()) {
            allText += `\n\n--- Page ${i + 1} ---\n${text.trim()}`;
            successfulPages++;
            console.log(`✅ Page ${i + 1} OCR successful: ${text.length} characters`);
          }
        } catch (pageError) {
          console.error(`❌ Error processing page ${i + 1}:`, pageError);
        }
      }

      await worker.terminate();
      worker = null;

      const processingTime = Date.now() - startTime;
      console.log('✅ Fallback PDF OCR completed:', {
        totalPages: pageImages.length,
        successfulPages: successfulPages,
        textLength: allText.length,
        processingTimeMs: processingTime
      });

      return {
        text: allText.trim(),
        pageCount: pageImages.length,
        extractionMethod: 'ocr'
      };

    } catch (conversionError) {
      console.error('❌ Fallback PDF conversion failed:', conversionError);
      throw conversionError;
    }

  } catch (error) {
    const err = error as Error;
    console.error('❌ Fallback PDF OCR failed:', err.message);
    return { text: '', extractionMethod: 'ocr' };
  } finally {
    // Cleanup
    if (worker) {
      try {
        await worker.terminate();
      } catch (cleanupError) {
        console.error('⚠️ Error terminating worker in cleanup:', cleanupError);
      }
    }

    if (tempDir) {
      try {
        await fs.rmdir(tempDir, { recursive: true });
        console.log('🧹 Cleaned up fallback OCR files');
      } catch (cleanupError) {
        console.error('⚠️ Error cleaning up fallback files:', cleanupError);
      }
    }
  }
}

async function extractPdfWithOcr(buffer: Buffer): Promise<ExtractResult> {
  const { promises: fs } = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  
  // Import cmd utility
  const { run } = require('../utils/cmd');
  
  let inputPdfPath: string | null = null;
  let outputPdfPath: string | null = null;
  
  try {
    console.log('🤖 Starting PDF OCR extraction with ocrmypdf...');
    console.log('📊 PDF Buffer info:', {
      size: buffer.length,
      firstBytes: buffer.subarray(0, 10).toString('hex'),
      isPDF: buffer.subarray(0, 4).toString() === '%PDF'
    });

    // Validate PDF buffer
    if (buffer.length === 0) {
      throw new Error('PDF buffer is empty');
    }

    if (buffer.subarray(0, 4).toString() !== '%PDF') {
      console.warn('⚠️ Buffer does not start with PDF signature, but proceeding anyway');
    }

    // Check if ocrmypdf is available
    console.log('🔍 Checking if ocrmypdf is available...');
    try {
      await run('ocrmypdf', ['--version']);
      console.log('✅ ocrmypdf is available');
    } catch (versionError) {
      console.error('❌ ocrmypdf not found. Please install it:');
      console.error('   Windows: pip install ocrmypdf');
      console.error('   Or use: conda install -c conda-forge ocrmypdf');
      console.log('🔄 Falling back to Poppler + tesseract.js...');
      return await extractPdfWithFallbackOcr(buffer);
    }

    // Create temporary files using os.tmpdir() for better cross-platform support
    inputPdfPath = path.join(os.tmpdir(), `pdf-input-${Date.now()}-${Math.random().toString(36).substr(2, 9)}.pdf`);
    outputPdfPath = path.join(os.tmpdir(), `pdf-output-${Date.now()}-${Math.random().toString(36).substr(2, 9)}.pdf`);
    
    console.log('💾 Writing PDF buffer to temporary file...');
    await fs.writeFile(inputPdfPath, buffer);
    console.log('✅ PDF written to:', inputPdfPath);

    // Run ocrmypdf with execa - much cleaner than child_process
    console.log('🔄 Running ocrmypdf with execa...');
    
    // Avoid thread oversubscription: 1 thread per Tesseract, parallelized by pages
    const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
    
    const startTime = Date.now();
    const result = await run('ocrmypdf', [
      '--skip-text',      // don't OCR pages that already have text
      '--optimize', '1',  // light optimization (keeps it fast)
      '--jobs', '4',      // parallel pages (tune to your CPU)
      '--force-ocr',      // force OCR even on pages with text
      '--deskew',         // correct skewed pages
      '--clean',          // clean up the image before OCR
      '--remove-background', // remove background noise
      inputPdfPath!,
      outputPdfPath!
    ], { 
      env
    });
    
    const processingTime = Date.now() - startTime;
    
    console.log('📄 ocrmypdf completed:', {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      processingTimeMs: processingTime
    });

    // Check if output file was created
    try {
      await fs.access(outputPdfPath);
    } catch (accessError) {
      throw new Error('ocrmypdf did not create output file');
    }

    const outputStats = await fs.stat(outputPdfPath);
    console.log('✅ OCR processing completed:', {
      processingTimeMs: processingTime,
      outputFileSize: outputStats.size,
      outputPath: outputPdfPath
    });

    // Extract text from the OCR'd PDF using pdf-parse
    console.log('📖 Extracting text from OCR\'d PDF...');
    const ocrPdfBuffer = await fs.readFile(outputPdfPath);
    const ocrResult = await extractPdf(ocrPdfBuffer);
    
    console.log('✅ OCR text extraction completed:', {
      textLength: ocrResult.text.length,
      pageCount: ocrResult.pageCount,
      textPreview: ocrResult.text.substring(0, 200) + '...'
    });

    return {
      text: ocrResult.text,
      pageCount: ocrResult.pageCount,
      extractionMethod: 'ocr'
    };

  } catch (error) {
    const err = error as Error;
    console.error('❌ PDF OCR failed:', {
      error: err.message,
      stack: err.stack,
      inputPdfPath: inputPdfPath,
      outputPdfPath: outputPdfPath,
      isExecaError: err.name === 'ExecaError'
    });
    return { text: '', extractionMethod: 'ocr' };
  } finally {
    // Cleanup temporary files
    const filesToCleanup = [inputPdfPath, outputPdfPath].filter(Boolean);
    
    for (const filePath of filesToCleanup) {
      try {
        await fs.unlink(filePath);
        console.log(`🗑️ Deleted temporary file: ${path.basename(filePath)}`);
      } catch (cleanupError) {
        console.error(`⚠️ Error deleting file ${filePath}:`, cleanupError);
      }
    }
  }
}

async function extractWithTesseract(buffer: Buffer, contentType?: string): Promise<ExtractResult> {
  try {
    console.log('🤖 Starting Tesseract.js OCR extraction...');

    // Check if it's a PDF - use special PDF OCR function
    if (contentType === 'application/pdf' || contentType?.includes('pdf')) {
      console.log('📄 PDF detected, using pdf2pic + tesseract.js for OCR');
      return await extractPdfWithOcr(buffer);
    }
    
    // Check if it's an image format that Tesseract can handle
    const supportedImageTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/bmp', 'image/tiff'];
    if (contentType && !supportedImageTypes.includes(contentType.toLowerCase())) {
      console.log('⚠️ Unsupported image type for Tesseract.js:', contentType);
      return { text: '', extractionMethod: 'ocr' };
    }

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createWorker } = require('tesseract.js');
    
    const worker = await createWorker('eng', 1, {
      logger: (m: any) => {
        if (m.status === 'recognizing text') {
          console.log(`🔄 OCR Progress: ${Math.round(m.progress * 100)}%`);
        }
      }
    });

    const startTime = Date.now();
    const { data: { text } } = await worker.recognize(buffer);
    const processingTime = Date.now() - startTime;

    await worker.terminate();

    console.log('✅ Tesseract.js OCR completed:', {
      textLength: text.length,
      processingTimeMs: processingTime,
      textPreview: text.substring(0, 100) + '...'
    });

    return {
      text: text.trim(),
      extractionMethod: 'ocr'
    };
  } catch (error) {
    console.error('❌ Tesseract.js OCR failed:', error);
    return { text: '', extractionMethod: 'ocr' };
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

  // PDF - Hybrid approach: try native text first, then OCR if needed
  if (type === 'application/pdf' || ext === 'pdf' || contentType?.includes('pdf')) {
    console.log('📄 Starting PDF extraction with hybrid approach');

    // Step 1: Try native PDF text extraction first
    const nativeResult = await extractPdf(buffer);

    if (!nativeResult.text || nativeResult.text.trim().length === 0) {
      console.log('⚠️ Native PDF extraction returned no text');

      // If no text at all, try OCR if enabled
      if (OCR_FALLBACK_ENABLED) {
        console.log('🔄 Falling back to OCR for empty PDF');
        const ocrResult = await extractPdfWithOcr(buffer);
        return {
          ...ocrResult,
          pageCount: nativeResult.pageCount // Preserve page count from native extraction
        };
      } else {
        console.log('⚠️ OCR fallback disabled, returning empty result');
        return { ...nativeResult, extractionMethod: 'native' };
      }
    }

    // Step 2: Analyze text density to determine if OCR is needed
    if (HYBRID_EXTRACTION_ENABLED && nativeResult.pageCount) {
      const analysis = analyzeTextDensity(nativeResult.text, nativeResult.pageCount);

      if (analysis.needsOcr && OCR_FALLBACK_ENABLED) {
        console.log(`🔄 ${analysis.reason} - attempting OCR extraction`);

        const ocrResult = await extractPdfWithOcr(buffer);

        if (ocrResult.text && ocrResult.text.length > nativeResult.text.length) {
          console.log(`✅ OCR provided better results (${ocrResult.text.length} vs ${nativeResult.text.length} chars)`);
          return {
            ...ocrResult,
            pageCount: nativeResult.pageCount,
            textDensity: analysis.density
          };
        } else {
          console.log('⚠️ OCR did not provide better results, sticking with native extraction');
        }
      } else {
        console.log(`✅ ${analysis.reason} - using native PDF extraction`);
      }
    }

    // Return native result with metadata
    return {
      ...nativeResult,
      extractionMethod: 'native',
      textDensity: nativeResult.pageCount ? nativeResult.text.length / nativeResult.pageCount : undefined
    };
  }

  // DOCX
  if (type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx') {
    const r = await extractDocx(buffer);
    if (r.text) return r;
  }

  // XLSX
  if (type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || ext === 'xlsx') {
    const r = await extractXlsx(buffer);
    if (r.text) return r;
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

  // Images via Tesseract.js OCR
  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'tiff', 'bmp'].includes(ext)) {
    console.log('🖼️ Processing image file with OCR');
    const r = await extractWithTesseract(buffer, contentType);
    if (r.text) {
      console.log('✅ Image OCR successful:', r.text.length, 'characters extracted');
      return r;
    } else {
      console.log('⚠️ Image OCR failed or returned no text');
    }
  }

  // Fallback: best-effort UTF-8 decode
  console.log('⚠️ Using fallback UTF-8 extraction (this usually means extraction failed)');
  const fallbackText = buffer.toString('utf8');
  console.log('📝 Fallback extraction result:', {
    textLength: fallbackText.length,
    textPreview: fallbackText.substring(0, 200) + '...',
    containsBinaryData: /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\xFF]/.test(fallbackText.substring(0, 100))
  });
  return { text: fallbackText };
}
