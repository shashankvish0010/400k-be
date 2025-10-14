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
      '--optimize', '1',
      '--deskew',           // Add deskew to reduce processing overhead
      '--jobs', process.env.OCR_JOBS || jobs,
      '--sidecar', sidecar,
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
