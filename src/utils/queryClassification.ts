/**
 * Query Classification Utility
 * Determines whether a query should use deterministic or semantic search
 * 
 * Separation of Concerns: This module handles query classification logic only
 */

import { QuerySpec } from '../types/queryTransformation';
import logger from './logger';

export type QuerySearchMode = 'deterministic' | 'semantic';

export interface QueryClassificationResult {
  mode: QuerySearchMode;
  reason: string;
  confidence: number;
}

/**
 * Classify query to determine search mode
 * 
 * Deterministic mode is used when:
 * - Query has exact identifiers (PO numbers, invoice numbers, spec codes)
 * - Query has parties (specific names)
 * - Query has date range filters
 * - Intent is LISTING_REPORT
 * 
 * Semantic mode is used for:
 * - Topic-based queries
 * - Exploratory queries
 * - General QA
 * 
 * @param querySpec - Query specification to classify
 * @returns Classification result with mode and reasoning
 */
export function classifyQuerySearchMode(querySpec: QuerySpec): QueryClassificationResult {
  // Check for exact identifiers
  const hasExactIdentifiers = querySpec.exactIdentifiers && querySpec.exactIdentifiers.length > 0;
  
  // Check for parties
  const hasParties = querySpec.parties && querySpec.parties.length > 0;
  
  // Check for date range (date_range is a direct property of QuerySpec, not in filters)
  const hasDateRange = !!(querySpec.date_range?.from_year || querySpec.date_range?.to_year || 
                          querySpec.date_range?.from_date || querySpec.date_range?.to_date);
  
  // Check for listing intent
  const isListingIntent = querySpec.intent === 'LISTING_REPORT';
  
  // Check for explicit deterministic flag
  const explicitDeterministic = querySpec.retrievalCharacteristics?.useDeterministicMode === true;
  
  // ✅ DEBUG: Log all classification checks - USE LOGGER TO ENSURE VISIBILITY
  logger.info('🔍 [classifyQuerySearchMode] Classification checks:', {
    hasExactIdentifiers,
    exactIdentifiers: querySpec.exactIdentifiers,
    hasParties,
    parties: querySpec.parties,
    hasDateRange,
    date_range: querySpec.date_range,
    isListingIntent,
    intent: querySpec.intent,
    explicitDeterministic,
    useDeterministicMode: querySpec.retrievalCharacteristics?.useDeterministicMode
  });
  
  // Check for discovery entities
  const hasDiscoveryEntities = (querySpec.events?.length || 0) > 0 || 
                               (querySpec.incidents?.length || 0) > 0 || 
                               (querySpec.people_involved?.length || 0) > 0;

  // Check for page filter
  const hasPageFilter = !!querySpec.page_number;
  
  // Determine mode
  if (explicitDeterministic || hasExactIdentifiers || hasParties || hasDateRange || isListingIntent || hasDiscoveryEntities || hasPageFilter) {
    const reasons: string[] = [];
    if (explicitDeterministic) reasons.push('explicit flag');
    if (hasExactIdentifiers) reasons.push(`${querySpec.exactIdentifiers?.length} exact identifiers`);
    if (hasParties) reasons.push(`${querySpec.parties?.length} parties`);
    if (hasDateRange) reasons.push('date range filter');
    if (isListingIntent) reasons.push('listing intent');
    if (hasDiscoveryEntities) reasons.push('discovery entities');
    if (hasPageFilter) reasons.push(`page ${querySpec.page_number} filter`);
    
    return {
      mode: 'deterministic',
      reason: `Deterministic mode: ${reasons.join(', ')}`,
      confidence: 0.95
    };
  }
  
  // Default to semantic for exploratory queries
  return {
    mode: 'semantic',
    reason: 'Semantic mode: exploratory query (topics, concepts, general QA)',
    confidence: 0.90
  };
}

/**
 * Check if query should use deterministic mode
 * Convenience function for boolean checks
 */
export function shouldUseDeterministicMode(querySpec: QuerySpec): boolean {
  return classifyQuerySearchMode(querySpec).mode === 'deterministic';
}

/**
 * Log classification decision for debugging
 */
export function logQueryClassification(querySpec: QuerySpec, result: QueryClassificationResult): void {
  // ✅ DEBUG: Always log using logger for visibility
  logger.info('🔍 [QUERY CLASSIFICATION] Mode:', result.mode, '| Reason:', result.reason);
  logger.info('🔍 [QUERY CLASSIFICATION] Details:', {
    mode: result.mode,
    reason: result.reason,
    confidence: result.confidence,
    hasExactIdentifiers: querySpec.exactIdentifiers?.length || 0,
    exactIdentifiers: querySpec.exactIdentifiers,
    hasParties: querySpec.parties?.length || 0,
    parties: querySpec.parties,
    hasDateRange: !!(querySpec.date_range?.from_year || querySpec.date_range?.to_year || 
                     querySpec.date_range?.from_date || querySpec.date_range?.to_date),
    intent: querySpec.intent,
    useDeterministicMode: querySpec.retrievalCharacteristics?.useDeterministicMode
  });
  
  logger.info('🔍 Query classification:', {
    mode: result.mode,
    reason: result.reason,
    confidence: result.confidence,
    hasExactIdentifiers: querySpec.exactIdentifiers?.length || 0,
    hasParties: querySpec.parties?.length || 0,
    hasDateRange: !!(querySpec.date_range?.from_year || querySpec.date_range?.to_year || 
                     querySpec.date_range?.from_date || querySpec.date_range?.to_date),
    intent: querySpec.intent
  });
}
