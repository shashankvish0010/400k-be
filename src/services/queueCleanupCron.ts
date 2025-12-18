/**
 * Queue Cleanup Cron Job
 * 
 * Automatically cleans up old queue jobs to prevent Redis OOM
 * Runs every hour to keep Redis memory usage under control
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { cleanupOldJobs } from './queueService';

let cleanupJob: CronJob | null = null;

/**
 * Start the queue cleanup cron job
 */
export function startQueueCleanupCron(): void {
  // Run every hour (at minute 0)
  const cronExpression = '0 * * * *';
  
  cleanupJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🧹 Starting automatic queue cleanup...');
      const startTime = Date.now();
      
      try {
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
  
  logger.info('✅ Queue cleanup cron job started (runs every hour)');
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

