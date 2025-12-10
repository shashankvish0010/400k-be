/**
 * Queue Metrics Service
 * 
 * Provides metrics and observability for queue operations
 */

import { getQueueMetrics } from './queueService';
import logger from '../utils/logger';

/**
 * Get comprehensive queue metrics
 */
export async function getMetrics(): Promise<{
  queue: {
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
  };
  timestamp: string;
}> {
  try {
    const queueMetrics = await getQueueMetrics();
    return {
      queue: queueMetrics,
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    logger.error('❌ Failed to get queue metrics:', error);
    return {
      queue: {
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0
      },
      timestamp: new Date().toISOString()
    };
  }
}

/**
 * Log queue health status
 */
export async function logQueueHealth(): Promise<void> {
  try {
    const metrics = await getMetrics();
    logger.info('📊 Queue Health:', {
      waiting: metrics.queue.waiting,
      active: metrics.queue.active,
      completed: metrics.queue.completed,
      failed: metrics.queue.failed,
      delayed: metrics.queue.delayed,
      total: metrics.queue.waiting + metrics.queue.active + metrics.queue.completed + metrics.queue.failed
    });
  } catch (error) {
    logger.error('❌ Failed to log queue health:', error);
  }
}

