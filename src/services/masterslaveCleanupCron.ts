/**
 * Master-Slave Cleanup Cron Job
 * 
 * Cleans up old master-slave intermediate results from Redis
 * These are stored as: masterslave:{tenantId}:{sessionId}:iteration:{iteration}
 * 
 * Strategy:
 * - Clean up keys older than 6 hours (reduced from 24h TTL)
 * - These are intermediate results, don't need long retention
 * - Uses SCAN to find and delete old keys efficiently
 * - Runs every 30 minutes
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { getSharedRedisClient, isRedisAvailable, executeRedisCommand } from './redisConnectionManager';
import { getRedisMemoryInfo } from './redisMemoryMonitor';

let cleanupJob: CronJob | null = null;

const MASTERSLAVE_KEY_PATTERN = 'masterslave:*';
const MAX_AGE_MS = 6 * 3600 * 1000; // 6 hours (reduced from 24h)

/**
 * Clean up old master-slave intermediate results
 */
async function cleanupOldMasterSlaveResults(): Promise<{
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
      logger.debug('⚠️ Redis unavailable, skipping master-slave cleanup');
      return { keysScanned: 0, keysDeleted: 0, errors: 0 };
    }

    // Check memory before cleanup
    const memoryInfo = await getRedisMemoryInfo();
    
    if (memoryInfo && (memoryInfo.status === 'critical' || memoryInfo.usagePercentRss >= 90)) {
      logger.warn('⚠️ Skipping master-slave cleanup - Redis memory is critical', {
        usagePercent: `${memoryInfo.usagePercentRss.toFixed(1)}%`
      });
      return { keysScanned: 0, keysDeleted: 0, errors: 0 };
    }

    // Use SCAN to find all master-slave keys (more efficient than KEYS)
    const keysToDelete: string[] = [];
    let cursor = 0; // Start with 0 (number, not string)
    const now = Date.now();

    do {
      const result = await executeRedisCommand(
        async (client) => {
          const scanResult = await client.scan(cursor, {
            MATCH: MASTERSLAVE_KEY_PATTERN,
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

      // Check TTL and age for each key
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

          // If TTL is -1 (no expiration) or -2 (key doesn't exist), skip
          if (ttl === -1 || ttl === -2) {
            // Try to get the key's timestamp from its value
            const value = await executeRedisCommand(
              (c) => c.get(key),
              null
            );

            if (value) {
              try {
                const data = JSON.parse(value);
                if (data.timestamp) {
                  const keyAge = now - new Date(data.timestamp).getTime();
                  if (keyAge > MAX_AGE_MS) {
                    keysToDelete.push(key);
                  }
                } else {
                  // No timestamp, assume old and delete
                  keysToDelete.push(key);
                }
              } catch (parseError) {
                // Invalid JSON, delete it
                keysToDelete.push(key);
              }
            }
          } else if (ttl > 0) {
            // Key has TTL, check if it's close to expiration (within 1 hour of max age)
            // Convert TTL to age: if TTL is small, key is old
            const keyAge = (86400 - ttl) * 1000; // Approximate age (24h TTL - remaining TTL)
            if (keyAge > MAX_AGE_MS) {
              keysToDelete.push(key);
            }
          }
        } catch (keyError) {
          errors++;
          logger.debug(`Failed to check key ${key}:`, keyError);
        }
      }
    } while (cursor !== 0);

    // Delete old keys in batches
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
          logger.debug(`Failed to delete batch of keys:`, deleteError);
        }
      }
    }

  } catch (error) {
    logger.error('❌ Failed to cleanup old master-slave results:', error);
    errors++;
  }

  return { keysScanned, keysDeleted, errors };
}

/**
 * Start the master-slave cleanup cron job
 */
export function startMasterSlaveCleanupCron(): void {
  // Run every 30 minutes
  const cronExpression = '*/30 * * * *';
  
  cleanupJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🧹 Starting master-slave cleanup...');
      const startTime = Date.now();
      
      try {
        const result = await cleanupOldMasterSlaveResults();
        
        const duration = Date.now() - startTime;
        if (result.keysDeleted > 0) {
          logger.info('✅ Master-slave cleanup completed:', {
            keysScanned: result.keysScanned,
            keysDeleted: result.keysDeleted,
            errors: result.errors,
            duration: `${duration}ms`
          });
        } else {
          logger.debug('✅ Master-slave cleanup completed (no keys to clean)', {
            keysScanned: result.keysScanned
          });
        }
      } catch (error) {
        logger.error('❌ Master-slave cleanup cron job failed:', error);
      }
    },
    null, // onComplete
    true, // start immediately
    'America/New_York' // timezone
  );
  
  logger.info('✅ Master-slave cleanup cron job started (runs every 30 minutes)');
}

/**
 * Stop the master-slave cleanup cron job
 */
export function stopMasterSlaveCleanupCron(): void {
  if (cleanupJob) {
    cleanupJob.stop();
    cleanupJob = null;
    logger.info('✅ Master-slave cleanup cron job stopped');
  }
}
