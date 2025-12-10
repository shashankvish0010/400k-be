/**
 * Safety Check Helpers
 * 
 * Centralized safety checks to prevent empty contexts and ensure data integrity.
 */

import { SearchResult } from '../searchService';
import logger from '../../utils/logger';

/**
 * Ensure chunks array is not empty, with fallback to original chunks
 * 
 * @param chunks - Current chunks (may be empty)
 * @param fallback - Fallback chunks to use if current is empty
 * @param context - Context for logging (e.g., "compression", "pre-filtering")
 * @param maxFallbackChunks - Maximum chunks to return in fallback (default: 500)
 * @returns Non-empty chunks array
 */
export function ensureNonEmptyChunks(
  chunks: SearchResult[],
  fallback: SearchResult[],
  context: string,
  maxFallbackChunks: number = 500
): SearchResult[] {
  if (chunks.length > 0) {
    return chunks;
  }
  
  if (fallback.length === 0) {
    logger.error(`❌ CRITICAL: Both ${context} result and fallback are empty!`, {
      context,
      fallbackLength: fallback.length
    });
    return fallback; // Return empty array as last resort
  }
  
  logger.error(`❌ CRITICAL: ${context} removed ALL chunks! Returning fallback chunks:`, {
    context,
    originalChunks: fallback.length,
    fallbackChunks: Math.min(fallback.length, maxFallbackChunks)
  });
  
  // Return limited fallback to prevent token overflow
  return fallback.slice(0, Math.min(fallback.length, maxFallbackChunks));
}

/**
 * Validate that chunks array has minimum required chunks
 * 
 * @param chunks - Chunks to validate
 * @param minChunks - Minimum required chunks
 * @param context - Context for logging
 * @returns true if validation passes
 */
export function validateMinChunks(
  chunks: SearchResult[],
  minChunks: number,
  context: string
): boolean {
  if (chunks.length >= minChunks) {
    return true;
  }
  
  logger.warn(`⚠️ ${context}: Chunks count (${chunks.length}) below minimum (${minChunks})`, {
    context,
    chunkCount: chunks.length,
    minChunks
  });
  
  return false;
}

/**
 * Validate that compression didn't remove too many chunks
 * 
 * @param originalChunks - Original chunks before compression
 * @param compressedChunks - Chunks after compression
 * @param minRetentionRatio - Minimum ratio of chunks to retain (default: 0.1 = 10%)
 * @returns true if retention is acceptable
 */
export function validateCompressionRetention(
  originalChunks: SearchResult[],
  compressedChunks: SearchResult[],
  minRetentionRatio: number = 0.1
): boolean {
  if (originalChunks.length === 0) {
    return true; // Nothing to validate
  }
  
  const retentionRatio = compressedChunks.length / originalChunks.length;
  
  if (retentionRatio >= minRetentionRatio) {
    return true;
  }
  
  logger.warn('⚠️ Compression retention below threshold:', {
    originalChunks: originalChunks.length,
    compressedChunks: compressedChunks.length,
    retentionRatio: `${(retentionRatio * 100).toFixed(1)}%`,
    minRetentionRatio: `${(minRetentionRatio * 100).toFixed(1)}%`
  });
  
  return false;
}



