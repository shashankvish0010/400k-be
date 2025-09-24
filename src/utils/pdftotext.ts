// utils/pdftotext.ts
import { run } from './cmd';

export async function pdftotextBuffer(pdfBuf: Buffer): Promise<string> {
  try {
    console.log('🔍 Checking if pdftotext is available...');
    // First check if pdftotext is available
    await run('pdftotext', ['-v']);
    console.log('✅ pdftotext is available');
    
    console.log('🔄 Running pdftotext extraction...');
    // use stdin/stdout to avoid tmp files
    const { stdout } = await run('pdftotext', ['-layout', '-', '-'], {
      maxBuffer: 64 * 1024 * 1024,
      env: process.env,
      input: pdfBuf as any
    } as any);
    
    console.log('✅ pdftotext extraction completed');
    return stdout ?? '';
  } catch (error) {
    console.error('❌ pdftotext failed:', error);
    throw new Error(`pdftotext not available or failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
