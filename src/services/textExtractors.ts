export interface ExtractResult {
  text: string;
  pageCount?: number;
  extractionMethod?: 'native' | 'ocr';
  textDensity?: number; // characters per page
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

async function extractWithTextract(buffer: Buffer): Promise<ExtractResult> {
  try {
    if (process.env.ENABLE_TEXTRACT !== 'true') {
      console.log('⚠️ Textract not enabled via ENABLE_TEXTRACT environment variable');
      return { text: '', extractionMethod: 'ocr' };
    }

    console.log('🤖 Starting Textract OCR extraction...');

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { TextractClient, DetectDocumentTextCommand } = require('@aws-sdk/client-textract');
    const textractRegion = process.env.TEXTRACT_REGION || process.env.AWS_REGION;
    const client = new TextractClient({ region: textractRegion });
    const command = new DetectDocumentTextCommand({ Document: { Bytes: buffer } });

    const startTime = Date.now();
    const res = await client.send(command);
    const processingTime = Date.now() - startTime;

    const lines = (res.Blocks || [])
      .filter((b: any) => b.BlockType === 'LINE')
      .map((b: any) => b.Text)
      .filter(Boolean);

    const extractedText = lines.join('\n');

    console.log('✅ Textract OCR completed:', {
      linesExtracted: lines.length,
      textLength: extractedText.length,
      processingTimeMs: processingTime,
      textPreview: extractedText.substring(0, 100) + '...'
    });

    return {
      text: extractedText,
      extractionMethod: 'ocr'
    };
  } catch (error) {
    console.error('❌ Textract OCR failed:', error);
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

  // Plain text and calendars
  if (type.startsWith('text/') || ext === 'txt' || type === 'text/calendar' || ext === 'ics') {
    console.log('📝 Using plain text extraction');
    return { text: buffer.toString('utf8') };
  }

  // PDF - Hybrid approach: try native text first, then OCR if needed
  if (type === 'application/pdf' || ext === 'pdf') {
    console.log('📄 Starting PDF extraction with hybrid approach');

    // Step 1: Try native PDF text extraction first
    const nativeResult = await extractPdf(buffer);

    if (!nativeResult.text || nativeResult.text.trim().length === 0) {
      console.log('⚠️ Native PDF extraction returned no text');

      // If no text at all, try OCR if enabled
      if (OCR_FALLBACK_ENABLED) {
        console.log('🔄 Falling back to OCR for empty PDF');
        const ocrResult = await extractWithTextract(buffer);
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

        const ocrResult = await extractWithTextract(buffer);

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

  // Images via Textract OCR
  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'tiff', 'bmp'].includes(ext)) {
    console.log('🖼️ Processing image file with OCR');
    const r = await extractWithTextract(buffer);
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
