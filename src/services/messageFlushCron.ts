/**
 * Message Flush Cron Job
 * 
 * Flushes messages from Redis to DB every 15 minutes
 * Implements write-behind caching pattern for efficient database usage
 * 
 * Flow:
 * 1. Get all sessions with pending messages in Redis
 * 2. Batch flush each session's messages to database
 * 3. Clear flushed messages from Redis
 * 4. Remove session from queue
 */

import { CronJob } from 'cron';
import logger from '../utils/logger';
import { flushMessagesToDB, getAllPendingMessageSessionIds } from './redisMessageService';

let flushJob: CronJob | null = null;

/**
 * Start the message flush cron job
 * Runs every 15 minutes to batch flush messages from Redis to DB
 */
export function startMessageFlushCron(): void {
  // Run every 15 minutes
  const cronExpression = '*/15 * * * *';
  
  flushJob = new CronJob(
    cronExpression,
    async () => {
      logger.info('🔄 Starting message flush cron job...');
      const startTime = Date.now();
      
      try {
        // Get all session IDs with pending messages in Redis
        const sessionIds = await getAllPendingMessageSessionIds();
        logger.info(`📋 Found ${sessionIds.length} sessions with pending messages in Redis`);
        
        if (sessionIds.length === 0) {
          logger.debug('✅ No pending messages to flush');
          return;
        }
        
        let flushedCount = 0;
        let failedCount = 0;
        let totalMessagesFlushed = 0;
        
        // Flush each session's messages
        for (const sessionId of sessionIds) {
          try {
            const flushed = await flushMessagesToDB(sessionId);
            if (flushed) {
              flushedCount++;
              // Count messages (approximate - each flush is 2 messages typically)
              // We could enhance this to return actual count if needed
              totalMessagesFlushed += 2; // Approximate
            }
          } catch (error) {
            failedCount++;
            logger.error('❌ Failed to flush messages for session:', {
              sessionId,
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }
        
        const duration = Date.now() - startTime;
        logger.info('✅ Message flush cron job completed:', {
          totalSessions: sessionIds.length,
          flushedCount,
          failedCount,
          estimatedMessagesFlushed: totalMessagesFlushed,
          duration: `${duration}ms`,
          avgTimePerSession: sessionIds.length > 0 ? `${Math.round(duration / sessionIds.length)}ms` : '0ms'
        });
      } catch (error) {
        logger.error('❌ Message flush cron job failed:', {
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined
        });
      }
    },
    null, // onComplete
    true, // start immediately
    'America/New_York' // timezone
  );
  
  logger.info('✅ Message flush cron job started (runs every 15 minutes)');
}

/**
 * Stop the message flush cron job
 */
export function stopMessageFlushCron(): void {
  if (flushJob) {
    flushJob.stop();
    flushJob = null;
    logger.info('✅ Message flush cron job stopped');
  }
}
