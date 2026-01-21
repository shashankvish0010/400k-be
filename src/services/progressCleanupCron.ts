/**
 * Progress Cleanup Cron Job
 * 
 * Cleans up old progress data from BullMQ jobs to prevent Redis memory bloat
 * Progress data is stored in job.progress field and can accumulate over time
 * 
 * Strategy:
 * - Clean progress for completed jobs older than 1 hour
 * - Clean progress for failed jobs older than 6 hours
 * - Uses BullMQ's job.updateProgress(null) to clear progress
 * - Runs every 30 minutes
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { getChatQueue, getPriorityChatQueue } from './queueService';
import { getRedisMemoryInfo } from './redisMemoryMonitor';

let cleanupJob: CronJob | null = null;

/**
 * Clean up old progress data from BullMQ jobs
 */
async function cleanupOldProgress(): Promise<{
  standardCleaned: number;
  priorityCleaned: number;
  totalCleaned: number;
}> {
  let standardCleaned = 0;
  let priorityCleaned = 0;

  try {
    // Check memory before cleanup
    const memoryInfo = await getRedisMemoryInfo();
    
    if (memoryInfo && (memoryInfo.status === 'critical' || memoryInfo.usagePercentRss >= 90)) {
      logger.warn('⚠️ Skipping progress cleanup - Redis memory is critical', {
        usagePercent: `${memoryInfo.usagePercentRss.toFixed(1)}%`
      });
      return { standardCleaned: 0, priorityCleaned: 0, totalCleaned: 0 };
    }

    const standardQueue = getChatQueue();
    const priorityQueue = getPriorityChatQueue();

    // Clean progress for completed jobs older than 1 hour
    const completedAge = 1 * 3600 * 1000; // 1 hour
    const failedAge = 6 * 3600 * 1000; // 6 hours

    // Get completed jobs and clear their progress
    const completedJobsStandard = await standardQueue.getJobs(['completed'], 0, 100);
    const completedJobsPriority = await priorityQueue.getJobs(['completed'], 0, 100);

    const now = Date.now();
    
    // Clean standard queue completed jobs
    for (const job of completedJobsStandard) {
      try {
        const finishedOn = job.finishedOn || job.processedOn || 0;
        const age = now - finishedOn;
        
        if (age > completedAge && job.progress) {
          await job.updateProgress(null as any); // Clear progress (BullMQ accepts null to clear)
          standardCleaned++;
        }
      } catch (error) {
        // Continue with other jobs
        logger.debug(`Failed to clean progress for job ${job.id}:`, error);
      }
    }

    // Clean priority queue completed jobs
    for (const job of completedJobsPriority) {
      try {
        const finishedOn = job.finishedOn || job.processedOn || 0;
        const age = now - finishedOn;
        
        if (age > completedAge && job.progress) {
          await job.updateProgress(null as any); // Clear progress (BullMQ accepts null to clear)
          priorityCleaned++;
        }
      } catch (error) {
        // Continue with other jobs
        logger.debug(`Failed to clean progress for job ${job.id}:`, error);
      }
    }

    // Clean failed jobs older than 6 hours
    const failedJobsStandard = await standardQueue.getJobs(['failed'], 0, 50);
    const failedJobsPriority = await priorityQueue.getJobs(['failed'], 0, 50);

    for (const job of failedJobsStandard) {
      try {
        const finishedOn = job.finishedOn || job.processedOn || 0;
        const age = now - finishedOn;
        
        if (age > failedAge && job.progress) {
          await job.updateProgress(null as any); // Clear progress (BullMQ accepts null to clear)
          standardCleaned++;
        }
      } catch (error) {
        // Continue with other jobs
        logger.debug(`Failed to clean progress for failed job ${job.id}:`, error);
      }
    }

    for (const job of failedJobsPriority) {
      try {
        const finishedOn = job.finishedOn || job.processedOn || 0;
        const age = now - finishedOn;
        
        if (age > failedAge && job.progress) {
          await job.updateProgress(null as any); // Clear progress (BullMQ accepts null to clear)
          priorityCleaned++;
        }
      } catch (error) {
        // Continue with other jobs
        logger.debug(`Failed to clean progress for failed job ${job.id}:`, error);
      }
    }

  } catch (error) {
    logger.error('❌ Failed to cleanup old progress:', error);
  }

  return {
    standardCleaned,
    priorityCleaned,
    totalCleaned: standardCleaned + priorityCleaned
  };
}

/**
 * Start the progress cleanup cron job
 */
export function startProgressCleanupCron(): void {
  // Run every 30 minutes
  const cronExpression = '*/30 * * * *';
  
  cleanupJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🧹 Starting progress cleanup...');
      const startTime = Date.now();
      
      try {
        const result = await cleanupOldProgress();
        
        const duration = Date.now() - startTime;
        if (result.totalCleaned > 0) {
          logger.info('✅ Progress cleanup completed:', {
            standardCleaned: result.standardCleaned,
            priorityCleaned: result.priorityCleaned,
            totalCleaned: result.totalCleaned,
            duration: `${duration}ms`
          });
        } else {
          logger.debug('✅ Progress cleanup completed (no progress data to clean)');
        }
      } catch (error) {
        logger.error('❌ Progress cleanup cron job failed:', error);
      }
    },
    null, // onComplete
    true, // start immediately
    'America/New_York' // timezone
  );
  
  logger.info('✅ Progress cleanup cron job started (runs every 30 minutes)');
}

/**
 * Stop the progress cleanup cron job
 */
export function stopProgressCleanupCron(): void {
  if (cleanupJob) {
    cleanupJob.stop();
    cleanupJob = null;
    logger.info('✅ Progress cleanup cron job stopped');
  }
}
