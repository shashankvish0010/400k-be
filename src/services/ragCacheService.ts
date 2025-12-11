import { EmbeddingResult } from './aiService';
import { SearchResult } from './searchService';
import { UnifiedAnalysisResult } from './unifiedQueryAnalysisService';
import { CombinedAnalysisResult } from './unifiedQueryAnalysisWithTaskPlanning';
import { TaskPlan } from '../types/taskPlanning';
import { CACHE_TTL } from '../config/retrievalConfig';
import { getSharedRedisClient, isRedisAvailable } from './redisConnectionManager';
import logger from '../utils/logger';

// Redis client reference (from shared connection manager)
let redisClient: any = null;
let redisAvailable = false;

// Global switch to bypass caching (e.g., to force full flow for every query)
const cacheDisabled = (process.env.DISABLE_RAG_CACHE || '').toLowerCase() === 'true';
if (cacheDisabled) {
  logger.warn('⚠️ RAG cache disabled via DISABLE_RAG_CACHE');
}

/**
 * Initialize Redis client using shared connection manager
 */
async function initializeRedis(): Promise<void> {
  try {
    const client = await getSharedRedisClient();
    
    if (!client) {
      logger.debug('📦 Redis not configured, using in-memory cache');
      redisAvailable = false;
      redisClient = null;
      return;
    }

    redisClient = client;
    redisAvailable = isRedisAvailable();
    
    if (redisAvailable) {
      logger.info('✅ Redis cache initialized (using shared connection)');
    } else {
      logger.warn('⚠️ Shared Redis connection not available for cache service');
    }
  } catch (error) {
    logger.warn('⚠️ Redis initialization failed, falling back to in-memory cache:', error);
    redisAvailable = false;
    redisClient = null;
  }
}

/**
 * Get Redis client (with automatic retry)
 */
async function getRedisClient(): Promise<any> {
  const client = await getSharedRedisClient();
  if (client) {
    redisClient = client;
    redisAvailable = isRedisAvailable();
  }
  return redisClient;
}

/**
 * Helper to execute Redis commands with error handling
 * Uses shared connection manager
 */
async function executeRedisCommand<T>(
  command: (client: any) => Promise<T>,
  fallbackValue: T | null = null
): Promise<T | null> {
  return executeRedisCommand(command, fallbackValue);
}

// Update redisAvailable status periodically
let _redisAvailable = false;
setInterval(async () => {
  _redisAvailable = isRedisAvailable();
  redisAvailable = _redisAvailable;
}, 2000);

// Initialize Redis on module load (will use shared connection manager)
initializeRedis().catch(err => {
  logger.warn('⚠️ Redis initialization error:', err);
});

/**
 * Gracefully disconnect Redis client
 * Note: Uses shared connection, so we don't close it here
 */
export async function disconnectRedis(): Promise<void> {
  // Clear local references (shared connection remains open)
  redisClient = null;
  redisAvailable = false;
  logger.info('✅ Redis cache disconnected (shared connection remains active)');
}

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
  embedding: CACHE_TTL.EMBEDDINGS * 1000,      // From config (24 hours default)
  searchResults: 300000,   // 5 minutes
  llmResponse: 600000,     // 10 minutes
  retrievalResults: 180000, // 3 minutes (retrieval results can change)
  ragContext: 120000,        // 2 minutes (RAG context is query-specific)
  queryAnalysis: CACHE_TTL.QUERY_ANALYSIS * 1000,  // From config (1 hour default)
  taskPlan: CACHE_TTL.TASK_PLAN * 1000            // From config (30 minutes default)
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
 * Get cached embedding (with Redis support)
 */
export async function getCachedEmbedding(
  query: string
): Promise<EmbeddingResult | null> {
  if (cacheDisabled) {
    return null;
  }
  const cacheKey = generateCacheKey('embedding', { query });
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(cacheKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for embedding:', { query: query.substring(0, 50) });
            return entry.data;
          } else {
            // Expired or invalid, remove from Redis
            await executeRedisCommand(
              (c) => c.del(cacheKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(cacheKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
      // Error already handled by executeRedisCommand, just log
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(cacheKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for embedding:', { query: query.substring(0, 50) });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(cacheKey);
  }

  return null;
}

/**
 * Set cached embedding (with Redis support)
 */
export async function setCachedEmbedding(
  query: string,
  embedding: EmbeddingResult,
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const cacheKey = generateCacheKey('embedding', { query });
  const entry = {
    data: embedding,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.embedding
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.embedding) / 1000)); // Ensure at least 1 second
    await executeRedisCommand(
      (c) => c.setEx(cacheKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached embedding in Redis:', { query: query.substring(0, 50) });
  }
  
  // Also store in in-memory cache (for local access)
  cache.set(cacheKey, {
    data: embedding,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.embedding
  });
  logger.debug('💾 Cached embedding:', { query: query.substring(0, 50) });
}

/**
 * Get cached search results (with Redis support)
 */
export async function getCachedSearchResults(
  cacheKey: string
): Promise<SearchResult[] | null> {
  if (cacheDisabled) {
    return null;
  }
  const fullKey = `search:${cacheKey}`;
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(fullKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && Array.isArray(entry.data) && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for search results:', { key: cacheKey });
            return entry.data;
          } else {
            // Expired or invalid, remove from Redis
            await executeRedisCommand(
              (c) => c.del(fullKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(fullKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(fullKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for search results:', { key: cacheKey });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(fullKey);
  }

  return null;
}

/**
 * Set cached search results (with Redis support)
 */
export async function setCachedSearchResults(
  cacheKey: string,
  results: SearchResult[],
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const fullKey = `search:${cacheKey}`;
  const entry = {
    data: results,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.searchResults
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.searchResults) / 1000));
    await executeRedisCommand(
      (c) => c.setEx(fullKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached search results in Redis:', { key: cacheKey, count: results.length });
  }
  
  // Also store in in-memory cache
  cache.set(fullKey, {
    data: results,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.searchResults
  });
  logger.debug('💾 Cached search results:', { key: cacheKey, count: results.length });
}

/**
 * Get cached LLM response (with Redis support)
 */
export async function getCachedLLMResponse(
  cacheKey: string
): Promise<string | null> {
  if (cacheDisabled) {
    return null;
  }
  const fullKey = `llm:${cacheKey}`;
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(fullKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && typeof entry.data === 'string' && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for LLM response:', { key: cacheKey });
            return entry.data;
          } else {
            // Expired or invalid, remove from Redis
            await executeRedisCommand(
              (c) => c.del(fullKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(fullKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(fullKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for LLM response:', { key: cacheKey });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(fullKey);
  }

  return null;
}

/**
 * Set cached LLM response (with Redis support)
 */
export async function setCachedLLMResponse(
  cacheKey: string,
  response: string,
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const fullKey = `llm:${cacheKey}`;
  const entry = {
    data: response,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.llmResponse
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.llmResponse) / 1000));
    await executeRedisCommand(
      (c) => c.setEx(fullKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached LLM response in Redis:', { key: cacheKey });
  }
  
  // Also store in in-memory cache
  cache.set(fullKey, {
    data: response,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.llmResponse
  });
  logger.debug('💾 Cached LLM response:', { key: cacheKey });
}

/**
 * Get cached retrieval results (with Redis support)
 * Caches the full retrieval result including chunks and documents
 */
export async function getCachedRetrievalResults(
  cacheKey: string
): Promise<{ chunks: SearchResult[]; documents: any[] } | null> {
  if (cacheDisabled) {
    return null;
  }
  const fullKey = `retrieval:${cacheKey}`;
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(fullKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for retrieval results:', { key: cacheKey });
            return entry.data;
          } else {
            // Expired or invalid, remove from Redis
            await executeRedisCommand(
              (c) => c.del(fullKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(fullKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(fullKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for retrieval results:', { key: cacheKey });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(fullKey);
  }

  return null;
}

/**
 * Set cached retrieval results (with Redis support)
 */
export async function setCachedRetrievalResults(
  cacheKey: string,
  data: { chunks: SearchResult[]; documents: any[] },
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const fullKey = `retrieval:${cacheKey}`;
  
  const entry = {
    data,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.retrievalResults
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.retrievalResults) / 1000));
    await executeRedisCommand(
      (c) => c.setEx(fullKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached retrieval results in Redis:', { key: cacheKey, chunkCount: data.chunks.length });
  }
  
  // Also store in in-memory cache
  cache.set(fullKey, {
    data,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.retrievalResults
  });
  logger.debug('💾 Cached retrieval results:', { key: cacheKey, chunkCount: data.chunks.length });
}

/**
 * Get cached RAG context (with Redis support)
 * Caches the complete CleanRAGContext
 */
export async function getCachedRAGContext(
  cacheKey: string
): Promise<any | null> {
  if (cacheDisabled) {
    return null;
  }
  const fullKey = `ragcontext:${cacheKey}`;
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(fullKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for RAG context:', { key: cacheKey });
            return entry.data;
          } else {
            // Expired or invalid, remove from Redis
            await executeRedisCommand(
              (c) => c.del(fullKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(fullKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(fullKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for RAG context:', { key: cacheKey });
    return entry.data;
  }

  if (entry) {
    // Expired entry, remove it
    cache.delete(fullKey);
  }

  return null;
}

/**
 * Set cached RAG context (with Redis support)
 */
export async function setCachedRAGContext(
  cacheKey: string,
  data: any,
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const fullKey = `ragcontext:${cacheKey}`;
  
  const entry = {
    data,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.ragContext
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.ragContext) / 1000));
    await executeRedisCommand(
      (c) => c.setEx(fullKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached RAG context in Redis:', { key: cacheKey });
  }
  
  // Also store in in-memory cache
  cache.set(fullKey, {
    data,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.ragContext
  });
  logger.debug('💾 Cached RAG context:', { key: cacheKey });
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
 * Get cached query analysis
 */
export async function getCachedQueryAnalysis(
  query: string,
  contextHash: string
): Promise<UnifiedAnalysisResult | CombinedAnalysisResult | null> {
  if (cacheDisabled) {
    return null;
  }
  const cacheKey = generateCacheKey('query_analysis', { query, contextHash });
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(cacheKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for query analysis:', { query: query.substring(0, 50) });
            return entry.data;
          } else {
            await executeRedisCommand(
              (c) => c.del(cacheKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(cacheKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(cacheKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for query analysis:', { query: query.substring(0, 50) });
    return entry.data;
  }

  if (entry) {
    cache.delete(cacheKey);
  }

  return null;
}

/**
 * Set cached query analysis
 */
export async function setCachedQueryAnalysis(
  query: string,
  contextHash: string,
  result: UnifiedAnalysisResult | CombinedAnalysisResult,
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const cacheKey = generateCacheKey('query_analysis', { query, contextHash });
  const entry = {
    data: result,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.queryAnalysis
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.queryAnalysis) / 1000));
    await executeRedisCommand(
      (c) => c.setEx(cacheKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached query analysis in Redis:', { query: query.substring(0, 50) });
  }
  
  // Also store in in-memory cache
  cache.set(cacheKey, {
    data: result,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.queryAnalysis
  });
  logger.debug('💾 Cached query analysis:', { query: query.substring(0, 50) });
}

/**
 * Get cached task plan
 */
export async function getCachedTaskPlan(
  query: string,
  querySpecHash: string
): Promise<TaskPlan | null> {
  if (cacheDisabled) {
    return null;
  }
  const cacheKey = generateCacheKey('task_plan', { query, querySpecHash });
  
  // Try Redis first if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    try {
      const cached = await executeRedisCommand(
        (c) => c.get(cacheKey),
        null
      );
      
      if (cached) {
        try {
          const entry = JSON.parse(cached);
          if (entry && entry.data && isCacheValid(new Date(entry.timestamp), entry.ttl)) {
            logger.debug('✅ Redis cache hit for task plan:', { query: query.substring(0, 50) });
            return entry.data;
          } else {
            await executeRedisCommand(
              (c) => c.del(cacheKey),
              undefined
            );
          }
        } catch (parseError) {
          logger.warn('⚠️ Redis cache parse error, removing invalid entry:', parseError);
          await executeRedisCommand(
            (c) => c.del(cacheKey),
            undefined
          );
        }
      }
    } catch (error) {
      logger.warn('⚠️ Redis get error, falling back to in-memory:', error);
    }
  }
  
  // Fallback to in-memory cache
  const entry = cache.get(cacheKey);
  if (entry && isCacheValid(entry.timestamp, entry.ttl)) {
    logger.debug('✅ In-memory cache hit for task plan:', { query: query.substring(0, 50) });
    return entry.data;
  }

  if (entry) {
    cache.delete(cacheKey);
  }

  return null;
}

/**
 * Set cached task plan
 */
export async function setCachedTaskPlan(
  query: string,
  querySpecHash: string,
  taskPlan: TaskPlan,
  ttl?: number
): Promise<void> {
  if (cacheDisabled) {
    return;
  }
  const cacheKey = generateCacheKey('task_plan', { query, querySpecHash });
  const entry = {
    data: taskPlan,
    timestamp: new Date().toISOString(),
    ttl: ttl || DEFAULT_TTL.taskPlan
  };
  
  // Store in Redis if available
  const client = await getRedisClient();
  if (client && isRedisAvailable()) {
    const ttlSeconds = Math.max(1, Math.floor((ttl || DEFAULT_TTL.taskPlan) / 1000));
    await executeRedisCommand(
      (c) => c.setEx(cacheKey, ttlSeconds, JSON.stringify(entry)),
      undefined
    );
    logger.debug('💾 Cached task plan in Redis:', { query: query.substring(0, 50) });
  }
  
  // Also store in in-memory cache
  cache.set(cacheKey, {
    data: taskPlan,
    timestamp: new Date(),
    ttl: ttl || DEFAULT_TTL.taskPlan
  });
  logger.debug('💾 Cached task plan:', { query: query.substring(0, 50) });
}

/**
 * Invalidate cache on document update
 */
export async function invalidateCacheOnDocumentUpdate(docId: string): Promise<void> {
  let invalidated = 0;
  
  // Invalidate in-memory cache
  for (const [key, entry] of cache.entries()) {
    if (entry.data && typeof entry.data === 'object') {
      const dataStr = JSON.stringify(entry.data);
      if (dataStr.includes(docId)) {
        cache.delete(key);
        invalidated++;
      }
    }
  }
  
  // Invalidate Redis cache (pattern matching)
  if (redisAvailable && redisClient) {
    try {
      // Note: Redis pattern matching requires SCAN which is async
      // For now, we'll just log - full implementation would use SCAN
      logger.debug('Redis cache invalidation for document updates requires SCAN (not implemented)');
    } catch (error) {
      logger.warn('⚠️ Redis invalidation error:', error);
    }
  }
  
  if (invalidated > 0) {
    logger.info(`🧹 Invalidated ${invalidated} cache entries for document ${docId}`);
  }
}

/**
 * Normalize query for cache key generation
 */
export function normalizeQueryForCache(query: string): string {
  // Normalize whitespace and case for better cache hits
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Generate context hash for cache key
 */
export function generateContextHash(
  sessionId?: string,
  conversationHistory?: Array<{ type: string; content: string }>
): string {
  const parts: string[] = [];
  if (sessionId) {
    parts.push(`session:${sessionId}`);
  }
  if (conversationHistory && conversationHistory.length > 0) {
    // Use last 3 messages for context hash
    const recent = conversationHistory.slice(-3);
    const contextStr = recent.map(m => `${m.type}:${m.content}`).join('|');
    parts.push(`context:${contextStr}`);
  }
  return parts.join('|') || 'no-context';
}

/**
 * Get cache statistics
 */
export function getCacheStats(): {
  totalEntries: number;
  embeddings: number;
  searchResults: number;
  llmResponses: number;
  queryAnalysis: number;
  taskPlans: number;
} {
  let embeddings = 0;
  let searchResults = 0;
  let llmResponses = 0;
  let queryAnalysis = 0;
  let taskPlans = 0;

  for (const key of cache.keys()) {
    if (key.startsWith('embedding:')) {
      embeddings++;
    } else if (key.startsWith('search:')) {
      searchResults++;
    } else if (key.startsWith('llm:')) {
      llmResponses++;
    } else if (key.includes('query_analysis')) {
      queryAnalysis++;
    } else if (key.includes('task_plan')) {
      taskPlans++;
    }
  }

  return {
    totalEntries: cache.size,
    embeddings,
    searchResults,
    llmResponses,
    queryAnalysis,
    taskPlans
  };
}

// Periodic cleanup of expired entries (every 5 minutes)
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    clearExpiredEntries();
  }, 5 * 60 * 1000);
}

