/**
 * QuerySpec Utility Functions
 *
 * Centralized utilities for QuerySpec operations, especially exhaustive retrieval checks
 * and intent-aware limit resolution.
 */

import { QuerySpec } from '../types/queryTransformation';
import { RLM_CHUNK_LIMITS } from '../config/retrievalConfig';

/**
 * Check if a query requires exhaustive retrieval
 *
 * @param querySpec - The QuerySpec to check
 * @returns true if exhaustive retrieval is required
 */
export function isExhaustiveQuery(querySpec: QuerySpec | undefined | null): boolean {
  if (!querySpec) {
    return false;
  }
  return querySpec.retrievalCharacteristics?.requiresExhaustiveRetrieval === true;
}

/**
 * Type guard to check if QuerySpec has exhaustive retrieval enabled
 *
 * @param querySpec - The QuerySpec to check
 * @returns Type guard result
 */
export function hasExhaustiveRetrieval(
  querySpec: QuerySpec | undefined | null
): querySpec is QuerySpec & {
  retrievalCharacteristics: {
    requiresExhaustiveRetrieval: true;
  };
} {
  return isExhaustiveQuery(querySpec);
}

/**
 * Get retrieval characteristics from QuerySpec with safe defaults
 *
 * @param querySpec - The QuerySpec to extract characteristics from
 * @returns Retrieval characteristics or undefined
 */
export function getRetrievalCharacteristics(querySpec: QuerySpec | undefined | null) {
  return querySpec?.retrievalCharacteristics;
}

/**
 * Check if query needs structured output
 *
 * @param querySpec - The QuerySpec to check
 * @returns true if structured output is needed
 */
export function needsStructuredOutput(querySpec: QuerySpec | undefined | null): boolean {
  return querySpec?.retrievalCharacteristics?.needsStructuredOutput === true;
}

/**
 * Resolve the guaranteed minimum chunk count that must reach the RLM for a given query.
 *
 * This is the HARD FLOOR used in the reranking pipeline. The floor is intent-driven so
 * that entity/case lookup queries (which can produce false "not found" if starved of
 * context) always receive adequate chunks, while general-QA queries stay lean for speed.
 *
 * Priority order:
 *  1. Exhaustive queries — always get the EXHAUSTIVE ceiling regardless of intent
 *  2. Intent-specific floor from RLM_CHUNK_LIMITS
 *  3. DEFAULT fallback if intent is undefined or unmapped
 *
 * IMPORTANT: Callers must use Math.max(getRLMChunkLimit(...), callerRequest) so that
 * the floor can never be violated by an upstream maxResults override.
 *
 * @param querySpec    - The QuerySpec (may be undefined for legacy callers)
 * @param isExhaustive - Whether the query is flagged as exhaustive retrieval
 * @returns Minimum chunk count guaranteed to reach the RLM
 */
export function getRLMChunkLimit(
  querySpec: QuerySpec | undefined | null,
  isExhaustive: boolean
): number {
  if (isExhaustive) {
    return RLM_CHUNK_LIMITS.EXHAUSTIVE;
  }

  const intent = querySpec?.intent;
  if (!intent) {
    return RLM_CHUNK_LIMITS.DEFAULT;
  }

  // Type-safe lookup: if the intent key exists in the map, use it; otherwise DEFAULT
  const key = intent as keyof typeof RLM_CHUNK_LIMITS;
  return RLM_CHUNK_LIMITS[key] ?? RLM_CHUNK_LIMITS.DEFAULT;
}

/**
 * Returns true when the query is targeting a specific named entity (case, matter, party).
 *
 * Used by the reranking pipeline to:
 *  1. Apply ACE pin-protection (guarantee entity-specific chunks survive reranking)
 *  2. Enrich the Jina query string with extracted party names for better cross-encoder signal
 *
 * @param querySpec - The QuerySpec to check
 * @returns true if the query is an entity-level lookup
 */
export function isEntityLookupIntent(querySpec: QuerySpec | undefined | null): boolean {
  if (!querySpec?.intent) {
    return false;
  }
  const entityIntents: ReadonlySet<string> = new Set([
    'SPECIFIC_CASE_LOOKUP',
    'MATTER_SUMMARY',
    'COUNTRY_CASES',
  ]);
  return entityIntents.has(querySpec.intent);
}
