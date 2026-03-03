/**
 * Query Type Detection Utilities
 * 
 * Detects different types of queries to optimize retrieval strategies:
 * - Relationship queries (multiple parties/entities)
 * - Exact match queries
 * - Complex queries requiring special handling
 */

import { isExactMatchQuery, hasExactMatchPattern } from './exactMatchDetection';

/**
 * Check if query is a relationship query (involves multiple parties/entities)
 * Relationship queries need special handling with lower thresholds and more results
 * 
 * @param query - The user query string
 * @param querySpec - Optional QuerySpec containing extracted entities
 * @returns true if query is a relationship query
 */
export function isRelationshipQuery(query: string, querySpec?: any): boolean {
  const lowerQuery = query.toLowerCase();

  // Check for relationship keywords
  const relationshipKeywords = [
    'involvement',
    'relationship',
    'between',
    'interaction',
    'connection',
    'association'
  ];

  const hasRelationshipKeyword = relationshipKeywords.some(keyword =>
    lowerQuery.includes(keyword)
  );

  // ✅ Check for "and"/"with" specifically as relationship connectors, not just noise
  const hasStrongConnector = /\s(with|between)\s/i.test(query);

  // Check if querySpec has multiple parties (strong indicator)
  const hasMultipleParties = querySpec?.parties && querySpec.parties.length >= 2;

  // Check for "X with Y" or "X and Y" patterns
  const hasEntityPairPattern = /(\w+)\s+(?:with|and|&)\s+(\w+)/i.test(query);

  return hasRelationshipKeyword || hasMultipleParties || hasEntityPairPattern;
}

/**
 * Check if query requires special retrieval handling
 * (e.g., relationship queries, exact matches, etc.)
 */
export function requiresSpecialRetrieval(query: string, querySpec?: any): {
  isRelationship: boolean;
  isExactMatch: boolean;
  needsMoreResults: boolean;
  lowerThreshold: boolean;
} {
  const isRelationship = isRelationshipQuery(query, querySpec);
  const isExactMatch = isExactMatchQuery(query, querySpec) || hasExactMatchPattern(query);

  return {
    isRelationship,
    isExactMatch,
    needsMoreResults: isRelationship, // Relationship queries need more results
    lowerThreshold: isRelationship // Relationship queries need lower score thresholds
  };
}

