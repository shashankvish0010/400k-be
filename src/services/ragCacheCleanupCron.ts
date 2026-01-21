/**
 * RAG Cache Cleanup Cron Job
 * 
 * Cleans up expired RAG cache entries from Redis
 * Cache keys: embedding:*, llm:*, retrieval:*, rag:*, queryAnalysis:*, taskPlan:*
 * 
 * Strategy:
 * - Use SCAN to find cache keys efficiently
 * - Check TTL and delete expired entries
 * - Also clean entries that are close to expiration (within 10% of TTL)
 * - Runs every 1 hour (cache has short TTLs, so less frequent cleanup needed)
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { getSharedRedisClient, isRedisAvailable, executeRedisCommand } from './redisConnectionManager';
import { getRedisMemoryInfo } from './redisMemoryMonitor';

let cleanupJob: CronJob | null = null;

const CACHE_KEY_PATTERNS = [
  'embedding:*',
  'llm:*',
  'retrieval:*',
  'rag:*',
  'queryAnalysis:*',
  'taskPlan:*'
];

/**
 * Clean up expired RAG cache entries
 */
async function cleanupExpiredRAGCache(): Promise<{
  keysScanned: number;
  keysDeleted: number;
  errors: number;
}> {
  let keysScanned = 0;
  let keysDeleted = 0;
  let errors = 0;

  try {
    const redisClient = await getSharedRedisClient();
    if (!redisClient || !isRedisAvailable()) {
      logger.debug('⚠️ Redis unavailable, skipping RAG cache cleanup');
      return { keysScanned: 0, keysDeleted: 0, errors: 0 };
    }

    // Check memory before cleanup
    const memoryInfo = await getRedisMemoryInfo();
    
    if (memoryInfo && (memoryInfo.status === 'critical' || memoryInfo.usagePercentRss >= 90)) {
      logger.warn('⚠️ Skipping RAG cache cleanup - Redis memory is critical', {
        usagePercent: `${memoryInfo.usagePercentRss.toFixed(1)}%`
      });
      return { keysScanned: 0, keysDeleted: 0, errors: 0 };
    }

    const keysToDelete: string[] = [];

    // Scan each cache key pattern
    for (const pattern of CACHE_KEY_PATTERNS) {
      let cursor = 0; // Start with 0 (number, not string)

      do {
        const result = await executeRedisCommand(
          async (client) => {
            const scanResult = await client.scan(cursor, {
              MATCH: pattern,
              COUNT: 100 // Process 100 keys at a time
            });
            // scan returns object with cursor and keys properties
            // Convert cursor to number for next iteration
            const nextCursor = typeof scanResult.cursor === 'string' 
              ? parseInt(scanResult.cursor, 10) 
              : (typeof scanResult.cursor === 'number' ? scanResult.cursor : 0);
            return { 
              cursor: nextCursor, 
              keys: (scanResult.keys || []) as string[] 
            };
          },
          { cursor: 0, keys: [] }
        );

        if (!result) {
          break; // Fallback returned, exit loop
        }

        cursor = result.cursor;
        const keys = result.keys || [];

        // Check TTL for each key
        for (const key of keys) {
          keysScanned++;
          
          try {
            // Get TTL (time to live in seconds)
            const ttl = await executeRedisCommand(
              (c) => c.ttl(key),
              -1
            );

            // Handle null/undefined ttl (shouldn't happen with fallback, but be safe)
            if (ttl === null || ttl === undefined) {
              continue;
            }

            // Delete if:
            // 1. TTL is -2 (key doesn't exist - shouldn't happen but handle it)
            // 2. TTL is -1 (no expiration set - should have TTL, delete it)
            // 3. TTL is 0 or very small (expired or about to expire)
            if (ttl === -2) {
              // Key doesn't exist, skip
              continue;
            } else if (ttl === -1) {
              // No expiration set - this shouldn't happen for cache entries
              // Delete it to prevent memory bloat
              keysToDelete.push(key);
            } else if (ttl <= 60) {
              // Expired or expiring within 1 minute - delete it
              keysToDelete.push(key);
            } else {
              // Check if entry is close to expiration (within 10% of original TTL)
              // For cache entries, we can be more aggressive
              // If TTL is less than 10% of typical TTL for that cache type, delete it
              const cacheType = key.split(':')[0];
              let minTTL = 300; // Default 5 minutes
              
              // Set minimum TTL based on cache type
              if (cacheType === 'embedding') {
                minTTL = 3600; // 1 hour (embeddings have 24h TTL, but we clean if <1h remaining)
              } else if (cacheType === 'llm') {
                minTTL = 300; // 5 minutes (llm has 10min TTL)
              } else if (cacheType === 'retrieval') {
                minTTL = 60; // 1 minute (retrieval has 3min TTL)
              } else if (cacheType === 'rag') {
                minTTL = 30; // 30 seconds (rag has 2min TTL)
              } else if (cacheType === 'queryAnalysis') {
                minTTL = 300; // 5 minutes (queryAnalysis has 1h TTL)
              } else if (cacheType === 'taskPlan') {
                minTTL = 120; // 2 minutes (taskPlan has 30min TTL)
              }

              if (ttl < minTTL) {
                keysToDelete.push(key);
              }
            }
          } catch (keyError) {
            errors++;
            logger.debug(`Failed to check cache key ${key}:`, keyError);
          }
        }
      } while (cursor !== 0);
    }

    // Delete expired keys in batches
    if (keysToDelete.length > 0) {
      const batchSize = 50; // Delete 50 keys at a time
      for (let i = 0; i < keysToDelete.length; i += batchSize) {
        const batch = keysToDelete.slice(i, i + batchSize);
        
        try {
          const deleted = await executeRedisCommand(
            async (client) => {
              if (batch.length === 1) {
                return await client.del(batch[0]);
              } else {
                return await client.del(batch);
              }
            },
            0
          );

          keysDeleted += deleted || 0;
        } catch (deleteError) {
          errors++;
          logger.debug(`Failed to delete batch of cache keys:`, deleteError);
        }
      }
    }

  } catch (error) {
    logger.error('❌ Failed to cleanup expired RAG cache:', error);
    errors++;
  }

  return { keysScanned, keysDeleted, errors };
}

/**
 * Start the RAG cache cleanup cron job
 */
export function startRAGCacheCleanupCron(): void {
  // Run every 1 hour (cache has short TTLs, less frequent cleanup needed)
  const cronExpression = '0 * * * *';
  
  cleanupJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🧹 Starting RAG cache cleanup...');
      const startTime = Date.now();
      
      try {
        const result = await cleanupExpiredRAGCache();
        
        const duration = Date.now() - startTime;
        if (result.keysDeleted > 0) {
          logger.info('✅ RAG cache cleanup completed:', {
            keysScanned: result.keysScanned,
            keysDeleted: result.keysDeleted,
            errors: result.errors,
            duration: `${duration}ms`
          });
        } else {
          logger.debug('✅ RAG cache cleanup completed (no expired keys to clean)', {
            keysScanned: result.keysScanned
          });
        }
      } catch (error) {
        logger.error('❌ RAG cache cleanup cron job failed:', error);
      }
    },
    null, // onComplete
    true, // start immediately
    'America/New_York' // timezone
  );
  
  logger.info('✅ RAG cache cleanup cron job started (runs every 1 hour)');
}

/**
 * Stop the RAG cache cleanup cron job
 */
export function stopRAGCacheCleanupCron(): void {
  if (cleanupJob) {
    cleanupJob.stop();
    cleanupJob = null;
    logger.info('✅ RAG cache cleanup cron job stopped');
  }
}
