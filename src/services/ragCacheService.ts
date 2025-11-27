/**
 * RAG Cache Service
 * 
 * Caches embeddings, search results, and LLM responses
 * Uses in-memory cache (can be replaced with Redis)
 */

import { EmbeddingResult } from './aiService';
import { SearchResult } from './searchService';
import logger from '../utils/logger';

/**
 * Cache entry with TTL
 */
interface CacheEntry<T> {
  data: T;
  timestamp: Date;
  ttl: number; // Time to live in milliseconds
}

/**
 * In-memory cache storage
 */
const cache = new Map<string, CacheEntry<any>>();

/**
 * Default TTL values (in milliseconds)
 */
const DEFAULT_TTL = {
  embedding: 3600000,      // 1 hour
  searchResults: 300000,   // 5 minutes
  llmResponse: 600000       // 10 minutes
};

/**
 * Generate cache key from operation and parameters
 */
export function generateCacheKey(
  operation: string,
  params: Record<string, any>
): string {
  // Sort params for consistent keys
  const sortedParams = Object.keys(params)
    .sort()
    .map(key => `${key}:${JSON.stringify(params[key])}`)
    .join('|');
  
  return `${operation}:${sortedParams}`;
}

/**
 * Check if cache entry is valid
 */
export function isCacheValid(timestamp: Date, ttl: number): boolean {
  const age = Date.now() - timestamp.getTime();
  return age < ttl;
}

/**
 * Get cached embedding
 */
export async function getCachedEmbedding(
  query: string
): Promise<EmbeddingResult | null> {
  const cacheKey = generateCacheKey('embedding', { query });
  const entry = cache.get(cacheKey);

  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ Cache hit for embedding:', { query: query.substring(0, 50) });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(cacheKey);
  }

  return null;
}

/**
 * Set cached embedding
 */
export async function setCachedEmbedding(
  query: string,
  embedding: EmbeddingResult,
  ttl?: number
): Promise<void> {
  const cacheKey = generateCacheKey('embedding', { query });
  cache.set(cacheKey, {
    data: embedding,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.embedding
  });
  logger.debug('💾 Cached embedding:', { query: query.substring(0, 50) });
}

/**
 * Get cached search results
 */
export async function getCachedSearchResults(
  cacheKey: string
): Promise<SearchResult[] | null> {
  const fullKey = `search:${cacheKey}`;
  const entry = cache.get(fullKey);

  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ Cache hit for search results:', { key: cacheKey });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(fullKey);
  }

  return null;
}

/**
 * Set cached search results
 */
export async function setCachedSearchResults(
  cacheKey: string,
  results: SearchResult[],
  ttl?: number
): Promise<void> {
  const fullKey = `search:${cacheKey}`;
  cache.set(fullKey, {
    data: results,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.searchResults
  });
  logger.debug('💾 Cached search results:', { key: cacheKey, count: results.length });
}

/**
 * Get cached LLM response
 */
export async function getCachedLLMResponse(
  cacheKey: string
): Promise<string | null> {
  const fullKey = `llm:${cacheKey}`;
  const entry = cache.get(fullKey);

  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ Cache hit for LLM response:', { key: cacheKey });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(fullKey);
  }

  return null;
}

/**
 * Set cached LLM response
 */
export async function setCachedLLMResponse(
  cacheKey: string,
  response: string,
  ttl?: number
): Promise<void> {
  const fullKey = `llm:${cacheKey}`;
  cache.set(fullKey, {
    data: response,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.llmResponse
  });
  logger.debug('💾 Cached LLM response:', { key: cacheKey });
}

/**
 * Clear expired cache entries
 */
export function clearExpiredEntries(): void {
  let cleared = 0;
  for (const [key, entry] of cache.entries()) {
    if (!isCacheValid(entry.timestamp, entry.ttl)) {
      cache.delete(key);
      cleared++;
    }
  }
  if (cleared > 0) {
    logger.debug(`🧹 Cleared ${cleared} expired cache entries`);
  }
}

/**
 * Clear all cache entries
 */
export function clearAllCache(): void {
  const size = cache.size;
  cache.clear();
  logger.info(`🧹 Cleared all cache entries (${size} entries)`);
}

/**
 * Get cache statistics
 */
export function getCacheStats(): {
  totalEntries: number;
  embeddings: number;
  searchResults: number;
  llmResponses: number;
} {
  let embeddings = 0;
  let searchResults = 0;
  let llmResponses = 0;

  for (const key of cache.keys()) {
    if (key.startsWith('embedding:')) {
      embeddings++;
    } else if (key.startsWith('search:')) {
      searchResults++;
    } else if (key.startsWith('llm:')) {
      llmResponses++;
    }
  }

  return {
    totalEntries: cache.size,
    embeddings,
    searchResults,
    llmResponses
  };
}

// Periodic cleanup of expired entries (every 5 minutes)
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    clearExpiredEntries();
  }, 5 * 60 * 1000);
}

