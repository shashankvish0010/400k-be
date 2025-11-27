/**
 * Chunk Filtering Utilities
 * 
 * Utilities for filtering chunks based on reranker scores and quality thresholds
 */

import { SearchResult } from '../services/searchService';
import logger from './logger';

/**
 * Filter chunks by reranker score threshold
 * Returns all chunks that meet minimum quality threshold
 */
export function filterChunksByRerankerScore(
  chunks: SearchResult[],
  minScore: number = 0.7,
  maxLimit?: number
): SearchResult[] {
  if (chunks.length === 0) {
    return [];
  }

  // Filter by reranker score
  const qualifiedChunks = chunks.filter(chunk => 
    (chunk.score || 0) >= minScore
  );

  // Apply max limit as safety cap if specified
  const finalChunks = maxLimit !== undefined && qualifiedChunks.length > maxLimit
    ? qualifiedChunks.slice(0, maxLimit)
    : qualifiedChunks;

  logger.info('🎯 Chunk filtering applied:', {
    inputCount: chunks.length,
    qualifiedCount: qualifiedChunks.length,
    finalCount: finalChunks.length,
    minScore,
    maxLimit: maxLimit || 'none',
    avgScore: finalChunks.length > 0
      ? finalChunks.reduce((sum, c) => sum + (c.score || 0), 0) / finalChunks.length
      : 0,
    scoreRange: finalChunks.length > 0
      ? {
          min: Math.min(...finalChunks.map(c => c.score || 0)),
          max: Math.max(...finalChunks.map(c => c.score || 0))
        }
      : null
  });

  return finalChunks;
}

/**
 * Calculate score statistics for chunks
 */
export function calculateScoreStatistics(chunks: SearchResult[]): {
  count: number;
  avgScore: number;
  minScore: number;
  maxScore: number;
  medianScore: number;
  qualifiedCount: number; // Count above 0.7 threshold
} {
  if (chunks.length === 0) {
    return {
      count: 0,
      avgScore: 0,
      minScore: 0,
      maxScore: 0,
      medianScore: 0,
      qualifiedCount: 0
    };
  }

  const scores = chunks.map(c => c.score || 0).sort((a, b) => a - b);
  const avgScore = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  const minScore = scores[0];
  const maxScore = scores[scores.length - 1];
  const medianScore = scores[Math.floor(scores.length / 2)];
  const qualifiedCount = scores.filter(s => s >= 0.7).length;

  return {
    count: chunks.length,
    avgScore,
    minScore,
    maxScore,
    medianScore,
    qualifiedCount
  };
}

