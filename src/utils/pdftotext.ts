// utils/pdftotext.ts
import { run } from './cmd';

// Timeout for pdftotext extraction (60 seconds)
const PDFTOTEXT_TIMEOUT_MS = 60000;

export async function pdftotextBuffer(pdfBuf: Buffer): Promise<string> {
  try {
    console.log('🔍 Checking if pdftotext is available...');
    // First check if pdftotext is available (with short timeout)
    await run('pdftotext', ['-v'], { timeout: 5000 });
    console.log('✅ pdftotext is available');
    
    console.log('🔄 Running pdftotext extraction...');
    const startTime = Date.now();
    
    // use stdin/stdout to avoid tmp files
    // Add timeout to prevent hanging on corrupted or complex PDFs
    const { stdout } = await run('pdftotext', ['-layout', '-', '-'], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: PDFTOTEXT_TIMEOUT_MS,
      env: process.env,
      input: pdfBuf as any
    } as any);
    
    const duration = Date.now() - startTime;
    console.log(`✅ pdftotext extraction completed in ${duration}ms`);
    return stdout ?? '';
  } catch (error: any) {
    const errorMsg = error?.message || String(error);
    const isTimeout = errorMsg.includes('timeout') || errorMsg.includes('ETIMEDOUT');
    
    if (isTimeout) {
      console.error(`❌ pdftotext timed out after ${PDFTOTEXT_TIMEOUT_MS}ms - PDF may be corrupted or too complex`);
    } else {
      console.error('❌ pdftotext failed:', errorMsg);
    }
    
    throw new Error(`pdftotext not available or failed: ${errorMsg}`);
  }
}
