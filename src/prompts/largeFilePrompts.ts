/**
 * Large File Processing Prompts
 * Used for OCR and text extraction from large PDF files
 */

export const LARGE_FILE_OCR_PROMPT = `Extract all text from this document page. Include:
1. All readable text content (preserve formatting, line breaks, and structure)
2. Headers, footers, and page numbers
3. Tables, lists, and structured data
4. Any visible metadata or annotations

Provide the text exactly as it appears, maintaining the document structure. If there are multiple columns, preserve the column layout.`;

