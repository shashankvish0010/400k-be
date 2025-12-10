/**
 * Memory Flush Cron Job
 * 
 * Flushes memory from Redis to DB every 15 minutes
 * Then deletes the flushed data from Redis
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { flushMemoryToDB, getAllMemorySessionIds } from './redisMemoryService';

let flushJob: CronJob | null = null;

/**
 * Start the memory flush cron job
 */
export function startMemoryFlushCron(): void {
  // Run every 15 minutes
  const cronExpression = '*/15 * * * *';
  
  flushJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🔄 Starting memory flush cron job...');
      const startTime = Date.now();
      
      try {
        // Get all session IDs with memory in Redis
        const sessionIds = await getAllMemorySessionIds();
        logger.info(`📋 Found ${sessionIds.length} sessions with memory in Redis`);
        
        let flushedCount = 0;
        let failedCount = 0;
        
        // Flush each session's memory
        for (const sessionId of sessionIds) {
          try {
            const flushed = await flushMemoryToDB(sessionId);
            if (flushed) {
              flushedCount++;
            }
          } catch (error) {
            failedCount++;
            logger.error('❌ Failed to flush memory for session:', {
              sessionId,
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }
        
        const duration = Date.now() - startTime;
        logger.info('✅ Memory flush cron job completed:', {
          totalSessions: sessionIds.length,
          flushedCount,
          failedCount,
          duration: `${duration}ms`
        });
      } catch (error) {
        logger.error('❌ Memory flush cron job failed:', error);
      }
    },
    null, // onComplete
    true, // start immediately
    'America/New_York' // timezone
  );
  
  logger.info('✅ Memory flush cron job started (runs every 15 minutes)');
}

/**
 * Stop the memory flush cron job
 */
export function stopMemoryFlushCron(): void {
  if (flushJob) {
    flushJob.stop();
    flushJob = null;
    logger.info('✅ Memory flush cron job stopped');
  }
}

