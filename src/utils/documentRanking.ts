/**
 * Document Ranking Utility
 * Calculates composite relevance scores and determines relevance tiers
 * 
 * Separation of Concerns: This module handles document ranking logic only
 */

import logger from './logger';
import { groupPagesIntoSegments, groupChunksBySection, PageSegment, SectionSegment } from './documentSegmentation';

export type RelevanceTier = 'exact_match' | 'highly_relevant' | 'relevant' | 'less_relevant';

export interface DocumentRankingMetrics {
  bestScore: number;
  avgScore: number;
  chunkCount: number;
  pageCoverage: number;
  hasExactMatch: boolean;
  compositeScore: number;
  relevanceTier: RelevanceTier;
}

/**
 * Calculate composite relevance score for document ranking
 * ✅ FIX: Prioritizes documents that provided proof (used in LLM, verified, mentioned in response)
 * Combines: best score (30%), average score (20%), chunk quality (15%), page coverage (5%),
 *           proof indicators (30%): used in LLM (15%), verified (10%), mentioned (5%)
 * 
 * @param metrics - Document metrics including proof indicators
 * @returns Composite score (0-1)
 */
export function calculateCompositeScore(metrics: {
  bestScore: number;
  avgScore: number;
  chunkCount: number;
  pageCoverage: number;
  hasExactMatch: boolean;
  // ✅ FIX: Add proof indicators
  hasUsedChunks?: boolean;        // Chunks were used in LLM generation
  verified?: boolean;              // Document was verified to contain information
  mentionedInResponse?: boolean;    // Document filename mentioned in response text
}): number {
  const { 
    bestScore, 
    avgScore, 
    chunkCount, 
    pageCoverage, 
    hasExactMatch,
    hasUsedChunks = false,
    verified = false,
    mentionedInResponse = false
  } = metrics;
  
  // Base composite score with weighted components (reduced weights to make room for proof)
  let composite = 
    (bestScore * 0.3) +           // Best score: 30% (reduced from 40%)
    (avgScore * 0.2) +            // Average score: 20% (reduced from 30%)
    (Math.min(chunkCount / 10, 1) * 0.15) +  // Chunk quality: 15% (reduced from 20%)
    (pageCoverage * 0.05);        // Page coverage: 5% (reduced from 10%)
  
  // ✅ FIX: Major boost for documents that provided proof
  if (hasUsedChunks) {
    composite += 0.15;  // 15% boost for chunks used in LLM
  }
  if (verified) {
    composite += 0.10;  // 10% boost for verified documents
  }
  if (mentionedInResponse) {
    composite += 0.05;  // 5% boost for documents mentioned in response
  }
  
  // Boost for exact matches
  if (hasExactMatch) {
    composite += 0.1;  // Reduced from 0.2 to make room for proof indicators
  }
  
  return Math.min(composite, 1.0);
}

/**
 * Determine relevance tier based on scores and proof indicators
 * ✅ FIX: Robust segmentation - works for all query types
 * 
 * exact_match: Documents that are mentioned OR verified
 *   - mentionedInResponse === true: LLM explicitly says information came from this document
 *   - verified === true: Chunks contain actual information (passes dual threshold verification)
 * 
 * highly_relevant: Documents that helped generate response but aren't exact proof
 *   - hasUsedChunks but NOT verified/mentioned: Chunks sent to LLM but can't verify exact match
 *   - High search scores but no proof of actual usage
 * 
 * less_relevant: Everything else
 * 
 * @param bestScore - Best chunk score
 * @param avgScore - Average chunk score
 * @param hasExactMatch - Whether document has exact match (search score >= 0.95)
 * @param hasUsedChunks - Whether document chunks were used in LLM
 * @param verified - Whether document was verified to contain information matching response
 * @param mentionedInResponse - Whether document was mentioned in response text
 * @returns Relevance tier
 */
export function determineRelevanceTier(
  bestScore: number,
  avgScore: number,
  hasExactMatch: boolean,
  hasUsedChunks: boolean = false,
  verified: boolean = false,
  mentionedInResponse: boolean = false
): RelevanceTier {
  // ✅ FIX: exact_match = Documents that are mentioned OR verified
  // Mentioned: LLM explicitly says information came from this document
  // Verified: Chunks contain actual information (passes dual threshold)
  if (mentionedInResponse || verified) {
    return 'exact_match';
  }
  
  // ✅ FIX: highly_relevant = Documents that helped but aren't exact proof
  // Chunks were sent to LLM but we can't verify they contain the exact information
  if (hasUsedChunks) {
    return 'highly_relevant';
  }
  
  // ✅ FIX: Documents with high search scores but no proof of usage
  // These might be relevant but weren't explicitly used in response
  if (bestScore >= 0.8 || avgScore >= 0.75) {
    return 'highly_relevant';
  }
  
  // ✅ FIX: Documents with moderate search scores -> map to highly_relevant
  if (bestScore >= 0.6 || avgScore >= 0.5) {
    return 'highly_relevant';
  }
  
  // ✅ FIX: Everything else
  return 'less_relevant';
}

/**
 * Calculate document ranking metrics
 * ✅ FIX: Accepts proof indicators to prioritize documents that provided proof
 * 
 * @param chunks - Document chunks with scores
 * @param totalPages - Total pages in document (for coverage calculation)
 * @param proofIndicators - Optional proof indicators
 * @returns Ranking metrics
 */
export function calculateDocumentMetrics(
  chunks: Array<{
    score?: number;
    page_number?: number;
    wasUsedInLLM?: boolean;
  }>,
  totalPages?: number,
  proofIndicators?: {
    verified?: boolean;
    mentionedInResponse?: boolean;
  }
): DocumentRankingMetrics {
  if (chunks.length === 0) {
    return {
      bestScore: 0,
      avgScore: 0,
      chunkCount: 0,
      pageCoverage: 0,
      hasExactMatch: false,
      compositeScore: 0,
      relevanceTier: 'less_relevant'
    };
  }
  
  const scores = chunks.map(c => c.score || 0);
  const bestScore = Math.max(...scores);
  const avgScore = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  const hasExactMatch = bestScore >= 0.95 || chunks.some(c => (c.score || 0) >= 0.95);
  
  // ✅ FIX: Check if any chunks were used in LLM
  const hasUsedChunks = chunks.some(c => c.wasUsedInLLM === true);
  
  // Calculate page coverage
  const uniquePages = new Set(chunks.map(c => c.page_number).filter(p => p !== undefined));
  const pageCoverage = totalPages && totalPages > 0
    ? Math.min(uniquePages.size / Math.min(totalPages, 20), 1.0) // Normalize to 20 pages max
    : uniquePages.size > 0
      ? Math.min(uniquePages.size / 10, 1.0) // Fallback: normalize to 10 pages
      : 0;
  
  const compositeScore = calculateCompositeScore({
    bestScore,
    avgScore,
    chunkCount: chunks.length,
    pageCoverage,
    hasExactMatch,
    hasUsedChunks,
    verified: proofIndicators?.verified || false,
    mentionedInResponse: proofIndicators?.mentionedInResponse || false
  });
  
  const relevanceTier = determineRelevanceTier(
    bestScore,
    avgScore,
    hasExactMatch,
    hasUsedChunks,
    proofIndicators?.verified || false,
    proofIndicators?.mentionedInResponse || false
  );
  
  return {
    bestScore,
    avgScore,
    chunkCount: chunks.length,
    pageCoverage,
    hasExactMatch,
    compositeScore,
    relevanceTier
  };
}

/**
 * Sort documents by relevance (proof first, then tier, then composite score)
 * ✅ FIX: Prioritizes documents that provided proof
 * 
 * @param documents - Documents with ranking metrics and proof indicators
 * @returns Sorted documents
 */
export function sortDocumentsByRelevance<T extends { 
  relevanceTier: RelevanceTier; 
  compositeScore: number;
  verified?: boolean;
}>(documents: T[]): T[] {
  const tierOrder: Record<RelevanceTier, number> = {
    'exact_match': 4,
    'highly_relevant': 3,
    'relevant': 2,
    'less_relevant': 1
  };
  
  return [...documents].sort((a, b) => {
    // ✅ FIX: First prioritize documents that provided proof (verified)
    const aHasProof = a.verified === true;
    const bHasProof = b.verified === true;
    if (aHasProof && !bHasProof) return -1;
    if (!aHasProof && bHasProof) return 1;
    
    // Then by relevance tier
    const tierDiff = tierOrder[b.relevanceTier] - tierOrder[a.relevanceTier];
    if (tierDiff !== 0) return tierDiff;
    
    // Then by composite score
    return b.compositeScore - a.compositeScore;
  });
}

/**
 * Group documents into queues by relevanceTier and sort within exact_match
 * ✅ FIX: Sorts exact_match by compositeScore (highest first) for easier access to most relevant docs
 * 
 * Processes documents and groups by relevanceTier. Within exact_match, sorts by compositeScore
 * so the most relevant verified documents appear at the top.
 * 
 * @param documents - Documents with relevanceTier, compositeScore, and bestScore
 * @returns Grouped documents: exact_match (sorted), then highly_relevant, then less_relevant
 */
export function groupDocumentsByRelevanceTier<T extends { 
  relevanceTier: RelevanceTier;
  compositeScore?: number;
  bestScore?: number;
}>(documents: T[]): T[] {
  // Initialize queues
  const exactMatchQueue: T[] = [];
  const highlyRelevantQueue: T[] = [];
  const lessRelevantQueue: T[] = [];
  
  // Process documents and group by tier
  for (const doc of documents) {
    switch (doc.relevanceTier) {
      case 'exact_match':
        exactMatchQueue.push(doc);
        break;
      case 'highly_relevant':
      case 'relevant': // Map 'relevant' to 'highly_relevant' queue
        highlyRelevantQueue.push(doc);
        break;
      case 'less_relevant':
        lessRelevantQueue.push(doc);
        break;
    }
  }
  
  // ✅ FIX: Sort exact_match queue by compositeScore (highest first) for easier access
  // Most relevant verified documents should be at the top
  exactMatchQueue.sort((a, b) => {
    // First by compositeScore (if available)
    const aScore = a.compositeScore ?? a.bestScore ?? 0;
    const bScore = b.compositeScore ?? b.bestScore ?? 0;
    if (bScore !== aScore) {
      return bScore - aScore;
    }
    // Then by bestScore as tiebreaker
    const aBest = a.bestScore ?? 0;
    const bBest = b.bestScore ?? 0;
    return bBest - aBest;
  });
  
  // Return in order: exact_match (sorted), then highly_relevant, then less_relevant
  return [...exactMatchQueue, ...highlyRelevantQueue, ...lessRelevantQueue];
}

/**
 * Detect if a document is mentioned in response text
 * ✅ FIX: Enhanced detection - catches more patterns for 100% reliability
 * 
 * Detects:
 * - Direct filename mentions (with or without extension)
 * - Document ID (UUID)
 * - Base filename without extension
 * - Patterns like "document", "pdf", "file" followed by filename
 * - Page references like "Page: X" or "Page X"
 * 
 * @param responseText - Response text to search
 * @param docId - Document ID
 * @param fileName - Document filename
 * @returns Whether document is mentioned
 */
export function isDocumentMentionedInResponse(
  responseText: string,
  docId?: string,
  fileName?: string
): boolean {
  if (!responseText) return false;
  
  const lowerResponse = responseText.toLowerCase();
  
  // ✅ FIX: Check for doc_id (UUID format) - can appear anywhere
  if (docId) {
    const docIdLower = docId.toLowerCase();
    // Check for full UUID
    if (lowerResponse.includes(docIdLower)) {
      return true;
    }
    // Check for UUID without dashes (some formats)
    const docIdNoDashes = docIdLower.replace(/-/g, '');
    if (docIdNoDashes.length > 10 && lowerResponse.includes(docIdNoDashes)) {
      return true;
    }
  }
  
  // ✅ FIX: Enhanced filename detection
  if (fileName) {
    const fileNameLower = fileName.toLowerCase();
    
    // Check full filename
    if (lowerResponse.includes(fileNameLower)) {
      return true;
    }
    
    // Extract base name without extension
    const baseName = fileName.replace(/\.[^/.]+$/, '');
    const baseNameLower = baseName.toLowerCase();
    
    // Check base name (without extension)
    if (baseNameLower.length > 5 && lowerResponse.includes(baseNameLower)) {
      return true;
    }
    
    // ✅ FIX: Check for patterns like "document: filename" or "pdf: filename"
    const documentPatterns = [
      `document: ${baseNameLower}`,
      `document ${baseNameLower}`,
      `pdf: ${baseNameLower}`,
      `pdf ${baseNameLower}`,
      `file: ${baseNameLower}`,
      `file ${baseNameLower}`,
      `from ${baseNameLower}`,
      `in ${baseNameLower}`
    ];
    
    for (const pattern of documentPatterns) {
      if (lowerResponse.includes(pattern)) {
        return true;
      }
    }
    
    // ✅ FIX: Check for page references with document name
    // Pattern: "Document: filename, Page: X" or "Page X of filename"
    const pagePatternWithDoc = new RegExp(`(page|p\\.?)\\s*\\d+.*${baseNameLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
    if (pagePatternWithDoc.test(responseText)) {
      return true;
    }
    
    // ✅ FIX: Check if filename appears near document/page keywords
    const docKeywords = ['document', 'pdf', 'file', 'page'];
    for (const keyword of docKeywords) {
      const keywordIndex = lowerResponse.indexOf(keyword);
      if (keywordIndex !== -1) {
        // Check if filename appears within 100 characters of keyword
        const context = lowerResponse.substring(
          Math.max(0, keywordIndex - 50),
          Math.min(lowerResponse.length, keywordIndex + 150)
        );
        if (context.includes(baseNameLower) || context.includes(fileNameLower)) {
          return true;
        }
      }
    }
  }
  
  return false;
}

/**
 * Log ranking metrics for debugging
 */
export function logRankingMetrics(metrics: DocumentRankingMetrics, docId?: string): void {
  logger.debug('📊 Document ranking metrics:', {
    docId: docId || 'unknown',
    tier: metrics.relevanceTier,
    compositeScore: metrics.compositeScore.toFixed(3),
    bestScore: metrics.bestScore.toFixed(3),
    avgScore: metrics.avgScore.toFixed(3),
    chunkCount: metrics.chunkCount,
    pageCoverage: metrics.pageCoverage.toFixed(2),
    hasExactMatch: metrics.hasExactMatch
  });
}
