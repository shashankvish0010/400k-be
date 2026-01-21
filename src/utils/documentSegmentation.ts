/**
 * Document Segmentation Utility
 * Groups pages and sections intelligently for better document presentation
 * 
 * Separation of Concerns: This module handles document segmentation only
 */

import logger from './logger';

export interface PageSegment {
  pageRange: string; // e.g., "5-7", "12"
  pages: number[];
  chunks: Array<{
    chunk_id: string;
    text: string;
    score: number;
    page_number?: number;
  }>;
  avgScore: number;
  chunkCount: number;
}

export interface SectionSegment {
  sectionTitle: string;
  pages: number[];
  chunks: Array<{
    chunk_id: string;
    text: string;
    score: number;
    page_number?: number;
    section_title?: string;
    clause_number?: string;
  }>;
  avgScore: number;
}

/**
 * Group pages into segments (consecutive pages grouped together)
 * 
 * @param chunks - Chunks with page numbers
 * @param maxGap - Maximum page gap before starting new segment (default: 2)
 * @returns Array of page segments
 */
export function groupPagesIntoSegments(
  chunks: Array<{
    page_number?: number;
    score?: number;
    chunk_id: string;
    text: string;
  }>,
  maxGap: number = 2
): PageSegment[] {
  // Group chunks by page
  const pageMap = new Map<number, Array<{
    score: number;
    chunk_id: string;
    text: string;
  }>>();
  
  for (const chunk of chunks) {
    if (chunk.page_number === undefined || chunk.page_number === null) continue;
    
    if (!pageMap.has(chunk.page_number)) {
      pageMap.set(chunk.page_number, []);
    }
    
    pageMap.get(chunk.page_number)!.push({
      score: chunk.score || 0,
      chunk_id: chunk.chunk_id,
      text: chunk.text
    });
  }
  
  if (pageMap.size === 0) {
    return [];
  }
  
  // Sort pages
  const sortedPages = Array.from(pageMap.keys()).sort((a, b) => a - b);
  
  // Group consecutive pages
  const segments: PageSegment[] = [];
  let currentSegment: number[] = [];
  
  for (let i = 0; i < sortedPages.length; i++) {
    const page = sortedPages[i];
    const prevPage = i > 0 ? sortedPages[i - 1] : null;
    
    // Start new segment if gap > maxGap pages
    if (prevPage !== null && page - prevPage > maxGap) {
      if (currentSegment.length > 0) {
        segments.push(createPageSegment(currentSegment, pageMap));
      }
      currentSegment = [];
    }
    
    currentSegment.push(page);
  }
  
  // Add final segment
  if (currentSegment.length > 0) {
    segments.push(createPageSegment(currentSegment, pageMap));
  }
  
  logger.debug('📄 Page segmentation:', {
    totalPages: sortedPages.length,
    segments: segments.length,
    avgPagesPerSegment: segments.length > 0 
      ? (sortedPages.length / segments.length).toFixed(1)
      : 0
  });
  
  return segments;
}

/**
 * Create a page segment from page numbers
 */
function createPageSegment(
  pages: number[],
  pageMap: Map<number, Array<{ score: number; chunk_id: string; text: string }>>
): PageSegment {
  const segmentChunks: PageSegment['chunks'] = [];
  let totalScore = 0;
  let chunkCount = 0;
  
  for (const page of pages) {
    const pageChunks = pageMap.get(page) || [];
    for (const chunk of pageChunks) {
      segmentChunks.push({
        chunk_id: chunk.chunk_id,
        text: chunk.text.substring(0, 300), // Limit text length
        score: chunk.score,
        page_number: page
      });
      totalScore += chunk.score;
      chunkCount++;
    }
  }
  
  const pageRange = pages.length === 1 
    ? `${pages[0]}`
    : `${pages[0]}-${pages[pages.length - 1]}`;
  
  return {
    pageRange,
    pages: [...pages],
    chunks: segmentChunks,
    avgScore: chunkCount > 0 ? totalScore / chunkCount : 0,
    chunkCount
  };
}

/**
 * Group chunks by section title
 * 
 * @param chunks - Chunks with section titles
 * @returns Array of section segments
 */
export function groupChunksBySection(
  chunks: Array<{
    section_title?: string;
    page_number?: number;
    score?: number;
    chunk_id: string;
    text: string;
    clause_number?: string;
  }>
): SectionSegment[] {
  const sectionMap = new Map<string, Array<{
    page: number;
    chunk: typeof chunks[0];
  }>>();
  
  // Group chunks by section
  for (const chunk of chunks) {
    const section = chunk.section_title || 'Uncategorized';
    
    if (!sectionMap.has(section)) {
      sectionMap.set(section, []);
    }
    
    if (chunk.page_number !== undefined && chunk.page_number !== null) {
      sectionMap.get(section)!.push({
        page: chunk.page_number,
        chunk
      });
    }
  }
  
  // Build section segments
  const segments: SectionSegment[] = [];
  
  for (const [sectionTitle, sectionChunks] of sectionMap.entries()) {
    const pages = [...new Set(sectionChunks.map(c => c.page))].sort((a, b) => a - b);
    const chunks = sectionChunks.map(c => ({
      chunk_id: c.chunk.chunk_id,
      text: c.chunk.text.substring(0, 300),
      score: c.chunk.score || 0,
      page_number: c.page,
      section_title: c.chunk.section_title,
      clause_number: c.chunk.clause_number
    }));
    
    const avgScore = chunks.length > 0
      ? chunks.reduce((sum, c) => sum + c.score, 0) / chunks.length
      : 0;
    
    segments.push({
      sectionTitle,
      pages,
      chunks,
      avgScore
    });
  }
  
  // Sort by average score (descending)
  segments.sort((a, b) => b.avgScore - a.avgScore);
  
  logger.debug('📑 Section segmentation:', {
    totalSections: segments.length,
    sectionsWithPages: segments.filter(s => s.pages.length > 0).length
  });
  
  return segments;
}
