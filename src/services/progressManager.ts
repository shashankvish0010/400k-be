/**
 * Progress Manager Service
 * 
 * Centralized service for managing progress updates with throttling,
 * error handling, and graceful degradation.
 * 
 * Features:
 * - Throttles updates to prevent Redis overload (max 1 update/second per job)
 * - Handles errors gracefully without breaking job processing
 * - Supports both sync and async callbacks
 * - Memory-efficient (doesn't store large objects)
 */

import { Job } from 'bullmq';
import logger from '../utils/logger';
import { ChainOfThoughtProgress, ProgressCallback } from '../types/progressTypes';
import { cleanupOldJobs } from './queueService';

/**
 * Throttle configuration
 */
const THROTTLE_INTERVAL_MS = 1000; // Max 1 update per second per job

/**
 * Map to track last update time per job
 * Key: jobId, Value: timestamp of last update
 */
const lastUpdateTime = new Map<string, number>();

/**
 * Map to track pending updates per job
 * Key: jobId, Value: latest pending progress
 */
const pendingUpdates = new Map<string, ChainOfThoughtProgress>();

/**
 * OOM error tracking for circuit breaker
 */
let consecutiveOOMErrors = 0;
const MAX_OOM_ERRORS = 3;
let lastOOMCleanupTime = 0;
const OOM_CLEANUP_COOLDOWN = 60000; // 1 minute cooldown between cleanups

/**
 * Flush pending updates for a job
 * Called when throttle interval expires
 */
async function flushPendingUpdate(jobId: string, job: Job, updateFn: (progress: ChainOfThoughtProgress) => Promise<void>): Promise<void> {
  const pending = pendingUpdates.get(jobId);
  if (!pending) {
    return;
  }

  try {
    await updateFn(pending);
    pendingUpdates.delete(jobId);
    lastUpdateTime.set(jobId, Date.now());
  } catch (error) {
    logger.warn(`Failed to flush pending progress update for job ${jobId}:`, error);
    // Don't throw - progress updates should never break job processing
  }
}

/**
 * Create a throttled progress callback for a BullMQ job
 * 
 * @param job - BullMQ job instance
 * @returns Progress callback that throttles updates
 */
export function createProgressCallback(job: Job): ProgressCallback {
  const jobId = job.id;
  if (!jobId) {
    logger.warn('Cannot create progress callback for job without ID');
    return () => {}; // Return no-op callback
  }

  // Update function that actually calls job.updateProgress
  const updateFn = async (progress: ChainOfThoughtProgress): Promise<void> => {
    // ✅ Circuit breaker: Skip updates if too many OOM errors
    if (consecutiveOOMErrors >= MAX_OOM_ERRORS) {
      return; // Skip to avoid log spam and reduce Redis load
    }
    
    try {
      // Always log master analysis updates at info level for visibility
      if (progress.metadata?.masterAnalysis) {
        logger.info('💾 Storing progress with master analysis to BullMQ:', {
          jobId,
          percentage: progress.percentage,
          step: progress.step,
          iteration: progress.metadata.iteration,
          confidence: progress.metadata.masterAnalysis.confidence,
          completeness: progress.metadata.masterAnalysis.completeness,
          hasReasoning: !!progress.metadata.masterAnalysis.reasoning,
          metadataKeys: Object.keys(progress.metadata || {}),
          masterAnalysisKeys: Object.keys(progress.metadata.masterAnalysis || {})
        });
      } else if (progress.step?.includes('iteration')) {
        // Log iteration steps even without master analysis
        logger.info('💾 Storing iteration progress to BullMQ:', {
          jobId,
          percentage: progress.percentage,
          step: progress.step,
          hasMetadata: !!progress.metadata,
          metadataKeys: progress.metadata ? Object.keys(progress.metadata) : []
        });
      }
      
      // Ensure we're passing the full object to BullMQ
      // BullMQ will serialize this to JSON, so ensure all nested properties are included
      const progressToStore = {
        percentage: progress.percentage,
        step: progress.step,
        message: progress.message,
        details: progress.details,
        metadata: progress.metadata // Explicitly include metadata
      };
      
      await job.updateProgress(progressToStore);
      
      // ✅ Reset OOM error counter on success
      consecutiveOOMErrors = 0;
      
      // Verify the update was successful by checking what was stored
      if (progress.metadata?.masterAnalysis) {
        logger.debug('✅ Progress with master analysis stored successfully', {
          jobId,
          step: progress.step
        });
      }
    } catch (error: any) {
      const errorMessage = error?.message || String(error) || 'Unknown error';
      const isOOM = errorMessage.includes('OOM') || errorMessage.includes('maxmemory');
      
      if (isOOM) {
        consecutiveOOMErrors++;
        
        if (consecutiveOOMErrors >= MAX_OOM_ERRORS) {
          logger.error('❌ Too many OOM errors, skipping progress updates to prevent log spam', {
            jobId,
            consecutiveOOMErrors,
            maxOOMErrors: MAX_OOM_ERRORS
          });
        } else {
          logger.warn(`⚠️ Redis OOM during progress update (${consecutiveOOMErrors}/${MAX_OOM_ERRORS}):`, {
            jobId,
            error: errorMessage
          });
        }
        
        // ✅ Trigger cleanup if enough time has passed since last cleanup
        const now = Date.now();
        if (now - lastOOMCleanupTime > OOM_CLEANUP_COOLDOWN) {
          lastOOMCleanupTime = now;
          cleanupOldJobs().catch(cleanupError => {
            logger.warn('Failed to cleanup jobs after OOM:', cleanupError);
          });
        }
      } else {
        logger.warn(`Failed to update progress for job ${jobId}:`, error);
        // Reset OOM counter on non-OOM errors
        consecutiveOOMErrors = 0;
      }
      // Don't throw - progress updates should never break job processing
    }
  };

  // Return throttled callback
  return async (progress: ChainOfThoughtProgress): Promise<void> => {
    const now = Date.now();
    const lastUpdate = lastUpdateTime.get(jobId) || 0;
    const timeSinceLastUpdate = now - lastUpdate;

    // Check if this is an important update that should bypass throttling
    // Master-slave iterations and steps with metadata should be sent immediately
    const isImportantUpdate = 
      progress.step?.includes('iteration') || 
      progress.step?.includes('ITERATION') ||
      !!progress.metadata?.masterAnalysis ||
      progress.percentage >= 50; // Updates after 50% are important

    // Store the latest progress (always update pending, even if throttled)
    pendingUpdates.set(jobId, progress);

    // If important update or enough time has passed, flush immediately
    if (isImportantUpdate || timeSinceLastUpdate >= THROTTLE_INTERVAL_MS) {
      await flushPendingUpdate(jobId, job, updateFn);
    } else {
      // Schedule flush after remaining time
      const remainingTime = THROTTLE_INTERVAL_MS - timeSinceLastUpdate;
      setTimeout(() => {
        flushPendingUpdate(jobId, job, updateFn).catch((error) => {
          logger.warn(`Failed to flush scheduled progress update for job ${jobId}:`, error);
        });
      }, remainingTime);
    }
  };
}

/**
 * Create a no-op progress callback
 * Useful when job is not available or progress tracking is disabled
 */
export function createNoOpProgressCallback(): ProgressCallback {
  return () => {
    // No-op
  };
}

/**
 * Clean up progress tracking for a completed job
 * Should be called when job completes or fails
 */
export function cleanupProgressTracking(jobId: string): void {
  lastUpdateTime.delete(jobId);
  pendingUpdates.delete(jobId);
}

/**
 * Force flush all pending updates for a job
 * Useful when job is about to complete
 */
export async function forceFlushProgress(jobId: string, job: Job): Promise<void> {
  const pending = pendingUpdates.get(jobId);
  if (!pending) {
    return;
  }

  try {
    await job.updateProgress(pending);
    pendingUpdates.delete(jobId);
    lastUpdateTime.set(jobId, Date.now());
  } catch (error) {
    logger.warn(`Failed to force flush progress for job ${jobId}:`, error);
  }
}


