/**
 * Exhaustive Query Validation Helpers
 * 
 * Validates completeness of exhaustive query results and detects potential gaps.
 */

import { QuerySpec } from '../../types/queryTransformation';
import logger from '../../utils/logger';

/**
 * Validation result for exhaustive queries
 */
export interface ValidationResult {
  isComplete: boolean;
  confidence: number; // 0-1 confidence in completeness
  warnings: string[];
  metadata: {
    expectedMinimum?: number;
    actualCount: number;
    estimatedTotal?: number;
    missingIndicators?: string[];
  };
}

/**
 * Validate exhaustive query completeness
 * 
 * @param query - The original query
 * @param results - The extracted results
 * @param expectedMinimum - Optional expected minimum count
 * @returns Validation result
 */
export function validateExhaustiveCompleteness(
  query: string,
  results: any[],
  expectedMinimum?: number
): ValidationResult {
  const warnings: string[] = [];
  const actualCount = results.length;
  
  // Check if count seems too low
  if (expectedMinimum && actualCount < expectedMinimum) {
    warnings.push(`Result count (${actualCount}) is below expected minimum (${expectedMinimum})`);
  }
  
  // Detect potential missing results based on query patterns
  const missingIndicators = detectIncompleteResults(query, results);
  if (missingIndicators.length > 0) {
    warnings.push(...missingIndicators);
  }
  
  // Calculate confidence
  let confidence = 1.0;
  if (expectedMinimum && actualCount < expectedMinimum) {
    confidence = Math.max(0.3, actualCount / expectedMinimum);
  }
  if (missingIndicators.length > 0) {
    confidence *= 0.8; // Reduce confidence if indicators suggest incompleteness
  }
  
  const isComplete = warnings.length === 0 && confidence >= 0.9;
  
  return {
    isComplete,
    confidence,
    warnings,
    metadata: {
      expectedMinimum,
      actualCount,
      missingIndicators: missingIndicators.length > 0 ? missingIndicators : undefined
    }
  };
}

/**
 * Detect incomplete results based on query patterns
 * 
 * @param query - The original query
 * @param results - The extracted results
 * @returns Array of warning messages
 */
export function detectIncompleteResults(query: string, results: any[]): string[] {
  const warnings: string[] = [];
  const queryLower = query.toLowerCase();
  
  // Check for "all" queries with low result counts
  if ((queryLower.includes('all ') || queryLower.includes('every ') || queryLower.includes('locate all')) && results.length < 10) {
    warnings.push('Query requests "all" results but only found a small number - may be incomplete');
  }
  
  // Check for specific identifiers mentioned in query
  const identifierPatterns = [
    /(?:part number|part #|spec|specification|code)\s+([A-Z0-9\-]+)/gi,
    /(?:PO|purchase order|invoice)\s+([A-Z0-9\-]+)/gi,
    /([A-Z]{2,}\d+[-\d]*[A-Z]?)/g // MS codes, etc.
  ];
  
  const mentionedIdentifiers = new Set<string>();
  for (const pattern of identifierPatterns) {
    const matches = query.matchAll(pattern);
    for (const match of matches) {
      if (match[1]) {
        mentionedIdentifiers.add(match[1].toUpperCase());
      }
    }
  }
  
  // Check if mentioned identifiers are in results
  if (mentionedIdentifiers.size > 0) {
    const resultIdentifiers = new Set<string>();
    for (const result of results) {
      // Check various identifier fields
      const id = (result.identifier || result.poNumber || result.invoiceNumber || result.specCode || result.partNumber || '').toUpperCase();
      if (id) {
        resultIdentifiers.add(id);
      }
    }
    
    const missingIdentifiers = Array.from(mentionedIdentifiers).filter(id => !resultIdentifiers.has(id));
    if (missingIdentifiers.length > 0) {
      warnings.push(`Query mentions identifiers that are not in results: ${missingIdentifiers.slice(0, 5).join(', ')}${missingIdentifiers.length > 5 ? '...' : ''}`);
    }
  }
  
  // Check for "for each" queries with low counts
  if (queryLower.includes('for each') && results.length < 5) {
    warnings.push('Query requests "for each" but found very few results - may be incomplete');
  }
  
  return warnings;
}

/**
 * Estimate expected result count based on query
 * 
 * @param query - The original query
 * @param querySpec - The QuerySpec
 * @returns Estimated expected count (or undefined if cannot estimate)
 */
export function estimateExpectedResultCount(
  query: string,
  querySpec: QuerySpec
): number | undefined {
  const queryLower = query.toLowerCase();
  
  // If query mentions specific identifiers, expect at least that many
  const identifierPatterns = [
    /(?:part number|part #|spec|specification|code)\s+([A-Z0-9\-]+)/gi,
    /(?:PO|purchase order|invoice)\s+([A-Z0-9\-]+)/gi,
  ];
  
  const mentionedCount = new Set<string>();
  for (const pattern of identifierPatterns) {
    const matches = query.matchAll(pattern);
    for (const match of matches) {
      if (match[1]) {
        mentionedCount.add(match[1].toUpperCase());
      }
    }
  }
  
  if (mentionedCount.size > 0) {
    return mentionedCount.size;
  }
  
  // If query has exact identifiers, expect at least that many
  if (querySpec.exactIdentifiers && querySpec.exactIdentifiers.length > 0) {
    return querySpec.exactIdentifiers.length;
  }
  
  // Cannot estimate
  return undefined;
}
