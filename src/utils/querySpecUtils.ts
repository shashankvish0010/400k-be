/**
 * QuerySpec Utility Functions
 * 
 * Centralized utilities for QuerySpec operations, especially exhaustive retrieval checks.
 */

import { QuerySpec } from '../types/queryTransformation';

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



