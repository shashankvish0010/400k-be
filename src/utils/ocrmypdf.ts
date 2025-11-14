// utils/ocrmypdf.ts
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function resolveOCRM() {
  try { await run('ocrmypdf', ['--version']); return { cmd: 'ocrmypdf', base: [] }; } catch {}
  try { await run('python', ['-m', 'ocrmypdf', '--version']); return { cmd: 'python', base: ['-m','ocrmypdf'] }; } catch {}
  throw new Error('ocrmypdf not found on PATH');
}

/**
 * Check if a PDF already has extractable text
 */
async function checkPdfHasText(pdfPath: string): Promise<boolean> {
  try {
    const pdfBuffer = await fs.readFile(pdfPath);
    
    // Validate PDF buffer before parsing
    if (!pdfBuffer || pdfBuffer.length === 0) {
      throw new Error('PDF buffer is empty or null');
    }
    
    // Check if buffer starts with PDF header
    const pdfHeader = pdfBuffer.subarray(0, 4).toString();
    if (pdfHeader !== '%PDF') {
      throw new Error('Invalid PDF header - buffer may be corrupted');
    }
    
    // Use pdf-parse to check if text is already present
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
    const parsePromise = pdfParse(pdfBuffer).then((res: any) => {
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
    
    let data: any;
    try {
      data = await Promise.race([parsePromise, timeoutPromise]);
    } catch (raceError: any) {
      console.error = originalError; // Restore before throwing
      throw raceError;
    }
    
    // Restore console.error
    console.error = originalError;
    const text = String(data?.text || '').trim();
    
    // Consider PDF to have text if it has more than 50 words
    const wordCount = text.split(/\s+/).filter((word: string) => word.length > 0).length;
    const hasText = wordCount > 50;
    
    console.log(`📊 PDF text check: ${wordCount} words, hasText: ${hasText}`);
    return hasText;
  } catch (error: any) {
    const errorMsg = error?.message || String(error);
    // Check for the specific "getBytes" error
    if (errorMsg.includes('getBytes') || errorMsg.includes('Cannot read properties of null')) {
      console.warn('⚠️ pdf-parse encountered corrupted PDF structure, assuming no text:', errorMsg);
    } else {
      console.warn('⚠️ Could not check PDF text, assuming no text:', errorMsg);
    }
    return false; // If we can't check, assume no text and proceed with OCR
  }
}

export async function ocrPdfBuffer(pdf: Buffer, jobs = '2') {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-'));
  const inPdf = path.join(tmp, 'in.pdf');
  const outPdf = path.join(tmp, 'out.pdf');
  const sidecar = path.join(tmp, 'out.txt');
  
  try {
    await fs.writeFile(inPdf, pdf);

    const { cmd, base } = await resolveOCRM();
    
    const env = {
      ...process.env,
      // falls back to the Heroku apt path if config var wasn't set for some reason
      TESSDATA_PREFIX: process.env.TESSDATA_PREFIX || '/app/.apt/usr/share/tesseract-ocr/5/tessdata',
      OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT || '1',
    };

    // First, check if the PDF already has text
    const hasText = await checkPdfHasText(inPdf);
    
    if (hasText) {
      console.log('📄 PDF already has text, extracting without OCR');
      // Extract text directly without OCR
      await run(cmd, [
        ...base,
        '--sidecar', sidecar,
        inPdf, outPdf
      ], { env, maxBuffer: 32 * 1024 * 1024 });
    } else {
      console.log('📄 PDF has no text, performing OCR');
      // Perform OCR only if no text is present
      await run(cmd, [
        ...base,
        '-l', process.env.OCR_LANG || 'eng',
        '--force-ocr',        // Force OCR on all pages
        '--optimize', '0',    // Disable optimization to avoid Ghostscript issues
        '--jobs', process.env.OCR_JOBS || jobs,
        '--sidecar', sidecar,
        '--tesseract-config', '--psm 6', // Use PSM 6 for uniform text blocks
        inPdf, outPdf
      ], { env, maxBuffer: 32 * 1024 * 1024 });
    }

    const text = await fs.readFile(sidecar, 'utf8');
    return { text, outPdfPath: outPdf, workdir: tmp };
  } catch (error) {
    // Cleanup on error
    try {
      await fs.rm(tmp, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn('⚠️ Could not cleanup OCR temp directory:', cleanupError);
    }
    throw error;
  }
}

// Page-by-page OCR processing to prevent memory overflow
export async function ocrPdfBufferPageByPage(pdf: Buffer, maxPages = 5) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-'));
  const inPdf = path.join(tmp, 'in.pdf');
  
  try {
    await fs.writeFile(inPdf, pdf);
    const { cmd, base } = await resolveOCRM();
    
    let combinedText = '';
    console.log(`📄 Processing up to ${maxPages} pages with OCR...`);
    
    const startTime = Date.now();
    const MAX_PROCESSING_TIME = 25000; // 25 seconds to stay under 30s Heroku limit
    
    for (let page = 1; page <= maxPages; page++) {
      // Timeout check
      const elapsed = Date.now() - startTime;
      if (elapsed > MAX_PROCESSING_TIME) {
        console.warn(`⚠️ Timeout approaching (${elapsed}ms), stopping at page ${page - 1}`);
        break;
      }
      
      // Memory check before each page
      const memUsage = process.memoryUsage();
      const rssMB = Math.round(memUsage.rss / 1024 / 1024);
      
      if (rssMB > 400) {
        console.warn(`⚠️ Memory ${rssMB}MB, stopping at page ${page - 1}`);
        break;
      }
      
      console.log(`🔄 Page ${page}/${maxPages} (Memory: ${rssMB}MB, Elapsed: ${elapsed}ms)`);
      
      const pageTmp = path.join(tmp, `p${page}`);
      await fs.mkdir(pageTmp, { recursive: true });
      const sidecar = path.join(pageTmp, 'out.txt');
      
      const env = {
        ...process.env,
        TESSDATA_PREFIX: process.env.TESSDATA_PREFIX || '/app/.apt/usr/share/tesseract-ocr/5/tessdata',
        OMP_THREAD_LIMIT: '1'
      };
      
      try {
        await run(cmd, [
          ...base,
          '-l', 'eng',
          '--force-ocr',
          '--optimize', '0', // Disable optimization for speed
          '--deskew', // Keep deskew for quality
          '--jobs', '1',
          '--pages', String(page),
          '--sidecar', sidecar,
          inPdf,
          path.join(pageTmp, 'out.pdf')
        ], { 
          env, 
          maxBuffer: 16 * 1024 * 1024,
          timeout: 10000 // 10 second timeout per page
        });
        
        const pageText = await fs.readFile(sidecar, 'utf8');
        combinedText += pageText + '\n\n';
        
        // Cleanup page temp files immediately
        await fs.rm(pageTmp, { recursive: true, force: true });
      } catch (err) {
        console.warn(`⚠️ Page ${page} OCR failed, skipping:`, err);
        // Cleanup on error
        try {
          await fs.rm(pageTmp, { recursive: true, force: true });
        } catch (cleanupError) {
          console.warn('⚠️ Could not cleanup page temp directory:', cleanupError);
        }
        continue;
      }
    }
    
    const finalElapsed = Date.now() - startTime;
    console.log(`✅ Page-by-page OCR completed: ${combinedText.length} characters extracted in ${finalElapsed}ms`);
    
    // If we have some text, return it even if we didn't process all pages
    if (combinedText.length > 0) {
      return { text: combinedText, outPdfPath: '', workdir: tmp };
    } else {
      throw new Error('OCR processing failed - no text extracted from any pages');
    }
  } catch (error) {
    await fs.rm(tmp, { recursive: true, force: true });
    throw error;
  }
}
