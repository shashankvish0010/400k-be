/**
 * QuerySpec Helper Functions
 * 
 * Utilities for merging and enriching QuerySpec objects.
 */

import { QuerySpec } from '../../types/queryTransformation';
import logger from '../../utils/logger';

/**
 * Merge QuerySpec characteristics from base and override
 * 
 * @param base - Base QuerySpec
 * @param override - Override QuerySpec (takes precedence)
 * @returns Merged QuerySpec
 */
export function mergeQuerySpecCharacteristics(
  base: QuerySpec | undefined | null,
  override: QuerySpec | undefined | null
): QuerySpec['retrievalCharacteristics'] | undefined {
  if (!base && !override) {
    return undefined;
  }
  
  const baseCharacteristics = base?.retrievalCharacteristics;
  const overrideCharacteristics = override?.retrievalCharacteristics;
  
  if (!baseCharacteristics && !overrideCharacteristics) {
    return undefined;
  }
  
  // Merge: override takes precedence, but preserve exhaustive flag from base if it exists
  // Ensure all required fields are set with defaults
  const merged: QuerySpec['retrievalCharacteristics'] = {
    requiresExhaustiveRetrieval: 
      baseCharacteristics?.requiresExhaustiveRetrieval || 
      overrideCharacteristics?.requiresExhaustiveRetrieval || 
      false,
    needsStructuredOutput: 
      overrideCharacteristics?.needsStructuredOutput ?? 
      baseCharacteristics?.needsStructuredOutput ?? 
      false,
    deterministicSort: 
      overrideCharacteristics?.deterministicSort ?? 
      baseCharacteristics?.deterministicSort ?? 
      false,
    disableQueryExpansion: 
      overrideCharacteristics?.disableQueryExpansion ?? 
      baseCharacteristics?.disableQueryExpansion ?? 
      false,
    ...baseCharacteristics,
    ...overrideCharacteristics
  };
  
  return merged;
}

/**
 * Enrich QuerySpec with characteristics from another QuerySpec
 * 
 * @param querySpec - QuerySpec to enrich
 * @param sourceCharacteristics - Source characteristics to merge in
 * @param context - Context for logging (optional)
 * @returns Enriched QuerySpec
 */
export function enrichQuerySpecWithCharacteristics(
  querySpec: QuerySpec,
  sourceCharacteristics: QuerySpec['retrievalCharacteristics'] | undefined,
  context?: { question?: string; index?: number }
): QuerySpec {
  if (!sourceCharacteristics) {
    return querySpec;
  }
  
  const beforeMerge = querySpec.retrievalCharacteristics?.requiresExhaustiveRetrieval;
  // Create a temporary QuerySpec-like object for merging
  const tempQuerySpec: Partial<QuerySpec> = {
    retrievalCharacteristics: sourceCharacteristics
  };
  const mergedCharacteristics = mergeQuerySpecCharacteristics(
    tempQuerySpec as QuerySpec,
    querySpec
  );
  const afterMerge = mergedCharacteristics?.requiresExhaustiveRetrieval;
  
  // Log if exhaustive flag was added during merge
  if (sourceCharacteristics.requiresExhaustiveRetrieval && !beforeMerge && afterMerge) {
    logger.info('✅ Forced exhaustive flag in QuerySpec enrichment:', {
      question: context?.question?.substring(0, 50),
      index: context?.index,
      beforeMerge,
      afterMerge,
      sourceExhaustive: sourceCharacteristics.requiresExhaustiveRetrieval
    });
  }
  
  return {
    ...querySpec,
    retrievalCharacteristics: mergedCharacteristics
  };
}

