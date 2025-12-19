/**
 * Queue Cleanup Cron Job
 * 
 * Automatically cleans up old queue jobs to prevent Redis OOM
 * Runs every 30 minutes to keep Redis memory usage under control
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { cleanupOldJobs } from './queueService';
import { getAllMemorySessionIds, flushMemoryToDB } from './redisMemoryService';

let cleanupJob: CronJob | null = null;

/**
 * Start the queue cleanup cron job
 */
export function startQueueCleanupCron(): void {
  // Run every 30 minutes to prevent memory from getting too high
  const cronExpression = '*/30 * * * *';
  
  cleanupJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🧹 Starting automatic queue cleanup...');
      const startTime = Date.now();
      
      try {
        // Try to flush memory first if memory is high (to free up space before cleanup)
        try {
          const { getRedisMemoryInfo } = await import('./redisMemoryMonitor');
          const memoryInfo = await getRedisMemoryInfo();
          
          if (memoryInfo && (memoryInfo.status === 'warning' || memoryInfo.status === 'critical' || memoryInfo.usagePercentRss >= 75)) {
            logger.info('💾 Memory usage is high, attempting to flush memory to DB before cleanup...');
            const sessionIds = await getAllMemorySessionIds();
            let flushedCount = 0;
            for (const sessionId of sessionIds.slice(0, 50)) { // Limit to 50 sessions to avoid timeout
              try {
                const flushed = await flushMemoryToDB(sessionId);
                if (flushed) flushedCount++;
              } catch (error) {
                // Continue with other sessions
              }
            }
            if (flushedCount > 0) {
              logger.info(`💾 Flushed ${flushedCount} sessions to DB before cleanup`);
            }
          }
        } catch (flushError) {
          logger.warn('⚠️ Failed to flush memory before cleanup, continuing anyway:', flushError);
        }
        
        const result = await cleanupOldJobs();
        
        const duration = Date.now() - startTime;
        logger.info('✅ Automatic queue cleanup completed:', {
          completedRemoved: result.completedRemoved,
          failedRemoved: result.failedRemoved,
          totalRemoved: result.totalRemoved,
          duration: `${duration}ms`
        });
      } catch (error) {
        logger.error('❌ Automatic queue cleanup failed:', error);
      }
    },
    null, // onComplete
    true, // start immediately
    'America/New_York' // timezone
  );
  
  logger.info('✅ Queue cleanup cron job started (runs every 30 minutes)');
}

/**
 * Stop the queue cleanup cron job
 */
export function stopQueueCleanupCron(): void {
  if (cleanupJob) {
    cleanupJob.stop();
    cleanupJob = null;
    logger.info('✅ Queue cleanup cron job stopped');
  }
}

