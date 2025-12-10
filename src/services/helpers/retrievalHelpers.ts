/**
 * Retrieval Helpers
 * 
 * Shared utilities for retrieval and filtering operations
 */

import { SearchResult } from '../searchService';
import { QuerySpec } from '../../types/queryTransformation';
import logger from '../../utils/logger';

/**
 * Filter chunks by QuerySpec criteria
 */
export function filterByQuerySpec(
  chunks: SearchResult[],
  querySpec: QuerySpec,
  minScore: number = 0.4
): SearchResult[] {
  return chunks.filter(chunk => {
    // Score threshold
    if ((chunk.score ?? 0) < minScore) {
      return false;
    }
    
    // Document reference filter
    if (querySpec.doc_refs && querySpec.doc_refs.length > 0) {
      if (!chunk.doc_id || !querySpec.doc_refs.includes(chunk.doc_id)) {
        return false;
      }
    }
    
    // Date range filter (if chunk has date metadata)
    if (querySpec.date_range) {
      const chunkDate = chunk.metadata?.date;
      if (chunkDate) {
        const date = new Date(chunkDate);
        if (querySpec.date_range.from_date && date < new Date(querySpec.date_range.from_date)) {
          return false;
        }
        if (querySpec.date_range.to_date && date > new Date(querySpec.date_range.to_date)) {
          return false;
        }
      }
    }
    
    return true;
  });
}

/**
 * Ensure document diversity
 * Limits chunks per document to ensure diversity
 */
export function ensureDocumentDiversity(
  chunks: SearchResult[],
  maxChunksPerDoc: number = 25,
  minDocuments: number = 50
): SearchResult[] {
  const docMap = new Map<string, SearchResult[]>();
  
  // Group chunks by document
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docMap.has(docId)) {
      docMap.set(docId, []);
    }
    docMap.get(docId)!.push(chunk);
  }
  
  // Select top chunks per document
  const selected: SearchResult[] = [];
  for (const [docId, docChunks] of docMap.entries()) {
    // Sort by score descending
    const sorted = [...docChunks].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    // Take top N chunks
    selected.push(...sorted.slice(0, maxChunksPerDoc));
  }
  
  // If we have fewer documents than minimum, try to include more chunks per document
  if (docMap.size < minDocuments && selected.length < chunks.length) {
    logger.warn(`Document diversity low: ${docMap.size} documents (min: ${minDocuments})`);
    // Keep all chunks if we're below minimum document count
    return chunks;
  }
  
  return selected;
}

/**
 * Truncate chunks by token limit
 */
export function truncateByTokens(
  chunks: SearchResult[],
  maxTokens: number,
  tokenCounter: (text: string) => number
): SearchResult[] {
  let totalTokens = 0;
  const selected: SearchResult[] = [];
  
  for (const chunk of chunks) {
    const chunkTokens = tokenCounter(chunk.text || '');
    if (totalTokens + chunkTokens <= maxTokens) {
      selected.push(chunk);
      totalTokens += chunkTokens;
    } else {
      break;
    }
  }
  
  return selected;
}

/**
 * Calculate composite score for chunk selection
 * Multi-criteria scoring for intelligent selection
 */
export function calculateCompositeScore(
  chunk: SearchResult,
  querySpec: QuerySpec,
  docUniqueness: number = 0.5,
  positionWeight: number = 0.1
): number {
  // Base relevance score (40%)
  const relevanceScore = (chunk.score ?? 0) * 0.4;
  
  // Query entity match (30%)
  let entityMatchScore = 0;
  const queryText = (querySpec.query_text || '').toLowerCase();
  const chunkText = (chunk.text || '').toLowerCase();
  
  // Check for party matches
  if (querySpec.parties) {
    const partyMatches = querySpec.parties.filter((party: string) => 
      chunkText.includes(party.toLowerCase())
    ).length;
    entityMatchScore += (partyMatches / querySpec.parties.length) * 0.15;
  }
  
  // Check for topic matches
  if (querySpec.topics) {
    const topicMatches = querySpec.topics.filter((topic: string) => 
      chunkText.includes(topic.toLowerCase())
    ).length;
    entityMatchScore += (topicMatches / querySpec.topics.length) * 0.15;
  }
  
  // Document uniqueness (15%)
  const uniquenessScore = docUniqueness * 0.15;
  
  // Position/recency (10%)
  // Prefer earlier pages (assuming lower page numbers are more important)
  const positionScore = chunk.page_number 
    ? Math.max(0, 1 - (chunk.page_number / 1000)) * positionWeight
    : 0.05;
  
  // Answer type diversity (5%)
  // This would require answer type detection, simplified here
  const diversityScore = 0.05;
  
  return relevanceScore + entityMatchScore + uniquenessScore + positionScore + diversityScore;
}

/**
 * Select chunks with diversity constraints
 * Ensures both relevance and document diversity
 */
export function selectWithDiversity(
  chunks: SearchResult[],
  maxChunks: number,
  maxChunksPerDoc: number = 5,
  minDocuments: number = 30,
  querySpec?: QuerySpec
): SearchResult[] {
  // Calculate composite scores
  const scoredChunks = chunks.map(chunk => ({
    chunk,
    score: querySpec 
      ? calculateCompositeScore(chunk, querySpec)
      : (chunk.score ?? 0)
  }));
  
  // Sort by composite score
  scoredChunks.sort((a, b) => b.score - a.score);
  
  // Select with diversity constraints
  const selected: SearchResult[] = [];
  const docCounts = new Map<string, number>();
  const docSet = new Set<string>();
  
  for (const { chunk } of scoredChunks) {
    const docId = chunk.doc_id || 'unknown';
    const docCount = docCounts.get(docId) || 0;
    
    // Check constraints
    if (selected.length >= maxChunks) break;
    if (docCount >= maxChunksPerDoc) continue;
    
    selected.push(chunk);
    docCounts.set(docId, docCount + 1);
    docSet.add(docId);
  }
  
  // If we have fewer documents than minimum, relax constraints
  if (docSet.size < minDocuments && selected.length < chunks.length) {
    logger.warn(`Document diversity low: ${docSet.size} documents (min: ${minDocuments}), relaxing constraints`);
    
    // Allow more chunks per document
    const relaxed: SearchResult[] = [];
    const relaxedDocCounts = new Map<string, number>();
    
    for (const { chunk } of scoredChunks) {
      const docId = chunk.doc_id || 'unknown';
      const docCount = relaxedDocCounts.get(docId) || 0;
      
      if (relaxed.length >= maxChunks) break;
      if (docCount >= maxChunksPerDoc * 2) continue; // Double the limit
      
      relaxed.push(chunk);
      relaxedDocCounts.set(docId, docCount + 1);
    }
    
    return relaxed;
  }
  
  return selected;
}

