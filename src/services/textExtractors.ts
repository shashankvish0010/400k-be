export interface ExtractResult {
  text: string;
  pageCount?: number;
}

export async function extractText(buffer: Buffer, contentType: string, fileName?: string): Promise<ExtractResult> {
  if (contentType.startsWith('text/')) {
    return { text: buffer.toString('utf8') };
  }
  if ((fileName || '').toLowerCase().endsWith('.ics') || contentType === 'text/calendar') {
    return { text: buffer.toString('utf8') };
  }
  // MVP fallback: best-effort utf8 decode; replace with pdf/docx/xlsx libs or Textract later
  return { text: buffer.toString('utf8') };
}
