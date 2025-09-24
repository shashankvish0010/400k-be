// utils/ocrmypdf.ts
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from './cmd';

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
    const env = { ...process.env, OMP_THREAD_LIMIT: '1' };

    await run(cmd, [
      ...base,
      '--force-ocr',        // Force OCR on all pages since we already checked word count
      '--optimize','1',     // keep it fast
      '--jobs', jobs,       // 1–2 on small dynos
      '--sidecar', sidecar, // capture plain text
      inPdf, outPdf
    ], { env });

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
