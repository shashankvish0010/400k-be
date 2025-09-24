// utils/pdftotext.ts
import { run } from './cmd';

export async function pdftotextBuffer(pdfBuf: Buffer): Promise<string> {
  // use stdin/stdout to avoid tmp files
  const { stdout } = await run('pdftotext', ['-layout', '-', '-'], {
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
    input: pdfBuf as any
  } as any);
  return stdout ?? '';
}
