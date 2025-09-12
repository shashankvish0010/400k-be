export interface ExtractResult {
  text: string;
  pageCount?: number;
}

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

async function extractWithTextractIfAvailable(buffer: Buffer): Promise<ExtractResult> {
  try {
    if (process.env.ENABLE_TEXTRACT !== 'true') return { text: '' };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { TextractClient, DetectDocumentTextCommand } = require('@aws-sdk/client-textract');
    const client = new TextractClient({ region: process.env.AWS_REGION });
    const command = new DetectDocumentTextCommand({ Document: { Bytes: buffer } });
    const res = await client.send(command);
    const lines = (res.Blocks || [])
      .filter((b: any) => b.BlockType === 'LINE')
      .map((b: any) => b.Text)
      .filter(Boolean);
    return { text: lines.join('\n') };
  } catch {
    return { text: '' };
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

  // Plain text and calendars
  if (type.startsWith('text/') || ext === 'txt' || type === 'text/calendar' || ext === 'ics') {
    console.log('📝 Using plain text extraction');
    return { text: buffer.toString('utf8') };
  }

  // PDF
  if (type === 'application/pdf' || ext === 'pdf') {
    console.log('📄 Using PDF extraction');
    const r = await extractPdf(buffer);
    if (r.text) {
      console.log('✅ PDF extraction returned text:', r.text.length, 'characters');
      return r;
    } else {
      console.log('⚠️ PDF extraction returned empty text, continuing to fallback');
    }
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

  // Images via Textract (optional)
  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'tiff', 'bmp'].includes(ext)) {
    const r = await extractWithTextractIfAvailable(buffer);
    if (r.text) return r;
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
