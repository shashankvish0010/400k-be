/**
 * Logging Helper Functions
 * 
 * Centralized logging utilities for consistent log format across services.
 */

import { QuerySpec } from '../../types/queryTransformation';
import logger from '../../utils/logger';

/**
 * Log exhaustive flag status
 * 
 * @param querySpec - QuerySpec to log
 * @param originalExhaustive - Original exhaustive flag value (if known)
 * @param mergedExhaustive - Merged exhaustive flag value (if known)
 * @param context - Additional context for logging
 */
export function logExhaustiveFlagStatus(
  querySpec: QuerySpec | undefined | null,
  originalExhaustive?: boolean,
  mergedExhaustive?: boolean,
  context?: Record<string, any>
): void {
  const characteristics = querySpec?.retrievalCharacteristics;
  const currentExhaustive = characteristics?.requiresExhaustiveRetrieval === true;
  
  logger.info('🔍 Exhaustive flag status:', {
    currentExhaustive,
    originalExhaustive,
    mergedExhaustive,
    retrievalCharacteristics: {
      requiresExhaustiveRetrieval: characteristics?.requiresExhaustiveRetrieval,
      maxRetrievalSize: characteristics?.maxRetrievalSize,
      needsStructuredOutput: characteristics?.needsStructuredOutput,
      deterministicSort: characteristics?.deterministicSort
    },
    ...context
  });
}

/**
 * Log compression decision details
 * 
 * @param requiresExhaustive - Whether exhaustive retrieval is required
 * @param needsCompression - Whether compression is needed
 * @param chunkCount - Current chunk count
 * @param estimatedTokens - Estimated token count
 * @param thresholds - Compression thresholds
 * @param context - Additional context
 */
export function logCompressionDecision(
  requiresExhaustive: boolean,
  needsCompression: boolean,
  chunkCount: number,
  estimatedTokens: number,
  thresholds: { chunks: number; tokens: number },
  context?: Record<string, any>
): void {
  logger.info('🔍 Compression decision:', {
    requiresExhaustive,
    needsCompression,
    chunkCount,
    chunkThreshold: thresholds.chunks,
    estimatedTokens,
    tokenThreshold: thresholds.tokens,
    wouldExceedChunkThreshold: chunkCount > thresholds.chunks,
    wouldExceedTokenThreshold: estimatedTokens > thresholds.tokens,
    ...context
  });
}

/**
 * Log filtering stage results
 * 
 * @param stage - Filtering stage name (e.g., "QuerySpec filtering", "Document diversity")
 * @param inputChunks - Chunks before filtering
 * @param outputChunks - Chunks after filtering
 * @param context - Additional context (thresholds, settings, etc.)
 */
export function logFilteringStage(
  stage: string,
  inputChunks: number,
  outputChunks: number,
  context?: Record<string, any>
): void {
  const removed = inputChunks - outputChunks;
  const reductionPercent = inputChunks > 0 
    ? `${((removed / inputChunks) * 100).toFixed(1)}%`
    : '0%';
  
  logger.info(`🔍 ${stage}:`, {
    inputChunks,
    outputChunks,
    removed,
    reductionPercent,
    ...context
  });
}

/**
 * Log QuerySpec characteristics for validation
 * 
 * @param querySpec - QuerySpec to log
 * @param context - Additional context
 */
export function logQuerySpecCharacteristics(
  querySpec: QuerySpec | undefined | null,
  context?: Record<string, any>
): void {
  const characteristics = querySpec?.retrievalCharacteristics;
  
  logger.info('🔍 QuerySpec characteristics:', {
    hasQuerySpec: !!querySpec,
    hasCharacteristics: !!characteristics,
    requiresExhaustiveRetrieval: characteristics?.requiresExhaustiveRetrieval,
    maxRetrievalSize: characteristics?.maxRetrievalSize,
    needsStructuredOutput: characteristics?.needsStructuredOutput,
    deterministicSort: characteristics?.deterministicSort,
    disableQueryExpansion: characteristics?.disableQueryExpansion,
    ...context
  });
}



