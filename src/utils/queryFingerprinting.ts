/**
 * Query Fingerprinting Utility
 * Creates deterministic hashes for query caching and reproducibility
 * 
 * Separation of Concerns: This module handles query fingerprinting only
 */

import { QuerySpec } from '../types/queryTransformation';
import crypto from 'crypto';
import logger from './logger';

/**
 * Generate deterministic fingerprint for QuerySpec
 * Used for caching and ensuring reproducibility
 * 
 * @param querySpec - Query specification to fingerprint
 * @returns Deterministic hash string
 */
export function generateQueryFingerprint(querySpec: QuerySpec): string {
  // Normalize and sort all relevant fields for deterministic hashing
  const fingerprintData = {
    query: (querySpec.query_text || '').toLowerCase().trim(),
    intent: querySpec.intent || 'GENERAL_QA',
    identifiers: (querySpec.exactIdentifiers || []).sort(),
    parties: (querySpec.parties || []).sort(),
    topics: (querySpec.topics || []).sort(),
    docRefs: (querySpec.doc_refs || []).sort(),
    dateRange: querySpec.date_range ? {
      from_year: querySpec.date_range.from_year,
      to_year: querySpec.date_range.to_year,
      from_date: querySpec.date_range.from_date,
      to_date: querySpec.date_range.to_date
    } : null,
    filters: querySpec.filters ? {
      doc_types: (querySpec.filters.doc_types || []).sort(),
      languages: (querySpec.filters.languages || []).sort(),
      file_extensions: (querySpec.filters.file_extensions || []).sort()
    } : null,
    retrievalCharacteristics: querySpec.retrievalCharacteristics ? {
      useDeterministicMode: querySpec.retrievalCharacteristics.useDeterministicMode,
      requiresExhaustiveRetrieval: querySpec.retrievalCharacteristics.requiresExhaustiveRetrieval,
      needsStructuredOutput: querySpec.retrievalCharacteristics.needsStructuredOutput
    } : null
  };
  
  // Create deterministic JSON string (sorted keys)
  const jsonString = JSON.stringify(fingerprintData, Object.keys(fingerprintData).sort());
  
  // Generate SHA-256 hash
  const hash = crypto.createHash('sha256').update(jsonString).digest('hex');
  
  logger.debug('🔑 Generated query fingerprint:', {
    fingerprint: hash.substring(0, 16) + '...',
    queryLength: fingerprintData.query.length,
    identifiersCount: fingerprintData.identifiers.length,
    partiesCount: fingerprintData.parties.length
  });
  
  return hash;
}

/**
 * Generate cache key for query transformation
 * Combines fingerprint with context hash for accurate caching
 * 
 * @param querySpec - Query specification
 * @param contextHash - Optional context hash (conversation history, etc.)
 * @returns Cache key string
 */
export function generateQueryCacheKey(querySpec: QuerySpec, contextHash?: string): string {
  const fingerprint = generateQueryFingerprint(querySpec);
  const context = contextHash || 'default';
  return `query:${fingerprint}:${context}`;
}

/**
 * Generate cache key for search results
 * 
 * @param querySpec - Query specification
 * @param options - Search options (maxResults, minScore, etc.)
 * @returns Cache key string
 */
export function generateSearchCacheKey(
  querySpec: QuerySpec,
  options: {
    maxResults?: number;
    minScore?: number;
    searchType?: string;
    docId?: string;
    tenantId?: string;
  } = {}
): string {
  const fingerprint = generateQueryFingerprint(querySpec);
  const optionsHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      maxResults: options.maxResults || 100,
      minScore: options.minScore || 0.6,
      searchType: options.searchType || 'hybrid',
      docId: options.docId || '',
      tenantId: options.tenantId || ''
    }))
    .digest('hex')
    .substring(0, 16);
  
  return `search:${fingerprint}:${optionsHash}`;
}
