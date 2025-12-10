/**
 * Compression Helpers
 * 
 * Shared utilities for 5-tier compression pipeline
 */

import { SearchResult } from '../searchService';
import { QuerySpec } from '../../types/queryTransformation';
import { countTokens } from '../../utils/contextWindowManager';
import logger from '../../utils/logger';

/**
 * Extract keywords from QuerySpec (no LLM call)
 * Uses entities, parties, topics, and exact identifiers
 */
export function extractKeywordsFromQuerySpec(querySpec: QuerySpec): string[] {
  const keywords: string[] = [];
  
  // Add parties
  if (querySpec.parties && querySpec.parties.length > 0) {
    keywords.push(...querySpec.parties);
  }
  
  // Add case names
  if (querySpec.case_names && querySpec.case_names.length > 0) {
    keywords.push(...querySpec.case_names);
  }
  
  // Add topics
  if (querySpec.topics && querySpec.topics.length > 0) {
    keywords.push(...querySpec.topics);
  }
  
  // Add exact identifiers
  if (querySpec.exactIdentifiers && querySpec.exactIdentifiers.length > 0) {
    keywords.push(...querySpec.exactIdentifiers);
  }
  
  // Add must-have entities
  if (querySpec.mustHaveEntities && querySpec.mustHaveEntities.length > 0) {
    keywords.push(...querySpec.mustHaveEntities);
  }
  
  // Extract keywords from query text (simple heuristic)
  const queryText = querySpec.query_text || '';
  const words = queryText.toLowerCase().split(/\s+/);
  const importantWords = words.filter((word: string) => 
    word.length > 4 && 
    !['what', 'when', 'where', 'which', 'who', 'how', 'from', 'with', 'that', 'this', 'these', 'those'].includes(word)
  );
  keywords.push(...importantWords.slice(0, 10)); // Limit to top 10
  
  // Remove duplicates and return
  return [...new Set(keywords.map(k => k.toLowerCase()))];
}

/**
 * Extract snippet around keywords (heuristic-based)
 * Finds the best window around keywords in the text
 */
export function extractSnippetAroundKeywords(
  text: string,
  keywords: string[],
  windowSize: number = 200
): string {
  if (keywords.length === 0) {
    // No keywords, return first portion
    return text.substring(0, Math.min(500, text.length));
  }
  
  // Find positions of keywords in text (case-insensitive)
  const lowerText = text.toLowerCase();
  const keywordPositions: number[] = [];
  
  for (const keyword of keywords) {
    const lowerKeyword = keyword.toLowerCase();
    let pos = lowerText.indexOf(lowerKeyword);
    while (pos !== -1) {
      keywordPositions.push(pos);
      pos = lowerText.indexOf(lowerKeyword, pos + 1);
    }
  }
  
  if (keywordPositions.length === 0) {
    // Keywords not found, return first portion
    return text.substring(0, Math.min(500, text.length));
  }
  
  // Find the best window that covers most keywords
  keywordPositions.sort((a, b) => a - b);
  
  // Use the first keyword position as anchor
  const anchorPos = keywordPositions[0];
  const start = Math.max(0, anchorPos - windowSize);
  const end = Math.min(text.length, anchorPos + windowSize);
  
  // Try to include more keywords if possible
  let bestStart = start;
  let bestEnd = end;
  let maxKeywordsInWindow = 0;
  
  for (let i = 0; i < keywordPositions.length; i++) {
    const testStart = Math.max(0, keywordPositions[i] - windowSize);
    const testEnd = Math.min(text.length, keywordPositions[i] + windowSize);
    
    // Count keywords in this window
    const keywordsInWindow = keywordPositions.filter(pos => 
      pos >= testStart && pos <= testEnd
    ).length;
    
    if (keywordsInWindow > maxKeywordsInWindow) {
      maxKeywordsInWindow = keywordsInWindow;
      bestStart = testStart;
      bestEnd = testEnd;
    }
  }
  
  let snippet = text.substring(bestStart, bestEnd);
  
  // Add ellipsis if truncated
  if (bestStart > 0) snippet = '...' + snippet;
  if (bestEnd < text.length) snippet = snippet + '...';
  
  return snippet;
}

/**
 * Merge overlapping windows
 * Combines adjacent or overlapping text windows
 */
export function mergeWindows(windows: Array<{ start: number; end: number; text: string }>): string {
  if (windows.length === 0) return '';
  if (windows.length === 1) return windows[0].text;
  
  // Sort by start position
  const sorted = [...windows].sort((a, b) => a.start - b.start);
  
  // Merge overlapping windows
  const merged: Array<{ start: number; end: number; text: string }> = [];
  let current = sorted[0];
  
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    
    // Check if windows overlap or are adjacent (within 50 chars)
    if (next.start <= current.end + 50) {
      // Merge windows
      current = {
        start: current.start,
        end: Math.max(current.end, next.end),
        text: current.text + ' ... ' + next.text
      };
    } else {
      // No overlap, save current and start new
      merged.push(current);
      current = next;
    }
  }
  
  merged.push(current);
  
  return merged.map(w => w.text).join('\n\n---\n\n');
}

/**
 * Build structured context from chunks
 * Formats chunks with metadata for LLM consumption
 */
export function buildStructuredContext(
  chunks: SearchResult[],
  querySpec?: QuerySpec
): string {
  return chunks.map((chunk, idx) => {
    const docInfo: string[] = [];
    if (chunk.original_file_name) docInfo.push(`Document: ${chunk.original_file_name}`);
    if (chunk.page_number) docInfo.push(`Page: ${chunk.page_number}`);
    if (chunk.section_title) docInfo.push(`Section: ${chunk.section_title}`);
    if (chunk.metadata?.clause_number) docInfo.push(`Clause: ${chunk.metadata.clause_number}`);
    
    const docInfoStr = docInfo.length > 0 ? `${docInfo.join(', ')}\n` : '';
    const s3Info = chunk.s3_url ? `\n📄 Full Document: ${chunk.s3_url}` : '';
    
    return `${docInfoStr}${chunk.text}${s3Info}`;
  }).join('\n\n---\n\n');
}

/**
 * Estimate tokens for a set of chunks
 */
export function estimateTokensForChunks(chunks: SearchResult[]): number {
  return chunks.reduce((sum, chunk) => sum + countTokens(chunk.text || ''), 0);
}

/**
 * Estimate tokens for context string
 */
export function estimateTokensForContext(context: string): number {
  return countTokens(context);
}

