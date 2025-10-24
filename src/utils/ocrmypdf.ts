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

    await run(cmd, [
      ...base,
      '-l', process.env.OCR_LANG || 'eng',
      '--force-ocr',        // Force OCR on all pages since we already checked word count
      '--optimize', '0',    // Disable optimization to avoid Ghostscript issues
      '--jobs', process.env.OCR_JOBS || jobs,
      '--sidecar', sidecar,
      '--skip-text',        // Skip pages that already have text (faster)
      '--tesseract-config', '--psm 6', // Use PSM 6 for uniform text blocks
      inPdf, outPdf
    ], { env, maxBuffer: 32 * 1024 * 1024 }); // Reduced from 64MB to 32MB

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
