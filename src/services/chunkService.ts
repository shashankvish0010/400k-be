export interface ChunkOptions {
  chunkSize?: number;
  overlap?: number;
}

export interface ChunkWithMetadata {
  text: string;
  startIndex: number;
  endIndex: number;
  pageNumber?: number;
  sectionTitle?: string;
  clauseNumber?: string;
  sourceContext?: string;
}

export function simpleChunk(text: string, opts?: ChunkOptions): string[] {
  const size = opts?.chunkSize ?? 2000;
  const overlap = Math.min(opts?.overlap ?? 200, Math.floor(size / 2));
  const chunks: string[] = [];
  let i = 0; const n = text.length;
  while (i < n) {
    const end = Math.min(n, i + size);
    const piece = text.slice(i, end);
    if (piece.trim()) chunks.push(piece);
    if (end >= n) break;
    i = end - overlap;
  }
  return chunks;
}

// Enhanced chunking with legal document structure awareness
export function chunkWithLegalStructure(text: string, opts?: ChunkOptions): ChunkWithMetadata[] {
  const size = opts?.chunkSize ?? 2000;
  const overlap = Math.min(opts?.overlap ?? 200, Math.floor(size / 2));
  
  // Split text into lines for better structure analysis
  const lines = text.split('\n');
  const chunks: ChunkWithMetadata[] = [];
  
  let currentChunk = '';
  let startIndex = 0;
  let currentPage = 1;
  let currentSection = '';
  let currentClause = '';
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    
    // Detect page breaks
    if (isPageBreak(line)) {
      currentPage++;
      continue;
    }
    
    // Detect section headers
    const sectionTitle = detectSectionHeader(line);
    if (sectionTitle) {
      currentSection = sectionTitle;
      continue;
    }
    
    // Detect clause numbers
    const clauseNumber = detectClauseNumber(line);
    if (clauseNumber) {
      currentClause = clauseNumber;
    }
    
    // Add line to current chunk
    const lineWithNewline = line + '\n';
    const newChunk = currentChunk + lineWithNewline;
    
    // Check if we need to create a chunk
    if (newChunk.length >= size) {
      // Create chunk with current content
      if (currentChunk.trim()) {
        chunks.push({
          text: currentChunk.trim(),
          startIndex,
          endIndex: startIndex + currentChunk.length,
          pageNumber: currentPage,
          sectionTitle: currentSection || undefined,
          clauseNumber: currentClause || undefined,
          sourceContext: buildSourceContext(currentSection, currentClause, currentPage)
        });
      }
      
      // Start new chunk with overlap
      const overlapText = getOverlapText(currentChunk, overlap);
      currentChunk = overlapText + lineWithNewline;
      startIndex = startIndex + currentChunk.length - overlapText.length;
    } else {
      currentChunk = newChunk;
    }
  }
  
  // Add final chunk
  if (currentChunk.trim()) {
    chunks.push({
      text: currentChunk.trim(),
      startIndex,
      endIndex: startIndex + currentChunk.length,
      pageNumber: currentPage,
      sectionTitle: currentSection || undefined,
      clauseNumber: currentClause || undefined,
      sourceContext: buildSourceContext(currentSection, currentClause, currentPage)
    });
  }
  
  return chunks;
}

// Helper functions for legal document structure detection
function isPageBreak(line: string): boolean {
  // Common page break patterns
  return /^page\s+\d+$/i.test(line) || 
         /^\d+\s*$/i.test(line) || 
         /^---+\s*$/i.test(line) ||
         /^page\s*break/i.test(line);
}

function detectSectionHeader(line: string): string | null {
  // Common legal document section patterns
  const patterns = [
    /^(article|section|chapter)\s+[ivx\d]+/i,
    /^(clause|paragraph)\s+\d+/i,
    /^(whereas|now\s+therefore)/i,
    /^(definitions?|interpretation)/i,
    /^(scope|purpose|objectives?)/i,
    /^(terms?\s+and\s+conditions?)/i,
    /^(obligations?|duties?)/i,
    /^(liability|indemnity)/i,
    /^(termination|cancellation)/i,
    /^(governing\s+law|jurisdiction)/i
  ];
  
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (match) {
      return match[0].trim();
    }
  }
  
  return null;
}

function detectClauseNumber(line: string): string | null {
  // Common clause numbering patterns
  const patterns = [
    /^(\d+\.\d+)/,  // 1.1, 2.3, etc.
    /^\((\d+)\)/,   // (1), (2), etc.
    /^([a-z]\.)/,   // a., b., etc.
    /^\(([a-z])\)/, // (a), (b), etc.
    /^(\d+\))/,     // 1), 2), etc.
  ];
  
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (match) {
      return match[1];
    }
  }
  
  return null;
}

function getOverlapText(text: string, overlapSize: number): string {
  if (text.length <= overlapSize) return text;
  
  // Find the last sentence or paragraph break within overlap range
  const overlapText = text.slice(-overlapSize);
  const lastSentence = overlapText.lastIndexOf('.');
  const lastParagraph = overlapText.lastIndexOf('\n\n');
  
  const breakPoint = Math.max(lastSentence, lastParagraph);
  if (breakPoint > overlapSize / 2) {
    return overlapText.slice(breakPoint + 1);
  }
  
  return overlapText;
}

function buildSourceContext(section: string, clause: string, page: number): string {
  const parts = [];
  if (section) parts.push(`Section: ${section}`);
  if (clause) parts.push(`Clause: ${clause}`);
  if (page) parts.push(`Page: ${page}`);
  return parts.join(', ');
}
