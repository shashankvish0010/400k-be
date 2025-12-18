/**
 * Queue Service
 * 
 * Manages BullMQ queues for async chat processing
 * Uses Redis for queue storage and job management
 */

import { Queue, QueueOptions, Job, ConnectionOptions } from 'bullmq';
import logger from '../utils/logger';

// Redis connection configuration
// BullMQ requires connection options (ioredis style). Always return an object.
function getRedisConnection(): { host: string; port: number; password?: string; username?: string; tls?: Record<string, unknown> } {
  const redisUrl = process.env.REDIS_URL;
  const useTlsFlag = (process.env.REDIS_TLS || '').toLowerCase() === 'true';

  // Parse URL into connection options so we control TLS explicitly
  const buildConnectionFromUrl = (urlStr: string) => {
    const url = new URL(urlStr);
    const isRediss = url.protocol === 'rediss:';
    const useTls = useTlsFlag || isRediss;
    return {
      host: url.hostname,
      port: url.port ? parseInt(url.port, 10) : 6379,
      username: url.username || undefined,
      password: url.password || undefined,
      tls: useTls ? {} : undefined
    };
  };

  if (redisUrl) {
    try {
      const conn = buildConnectionFromUrl(redisUrl);
      logger.debug('Using REDIS_URL for BullMQ connection', {
        host: conn.host,
        port: conn.port,
        tls: !!conn.tls
      });
      return conn;
    } catch (err) {
      logger.warn('⚠️ Failed to parse REDIS_URL; falling back to env host/port', err);
    }
  }
  
  logger.warn('⚠️ REDIS_URL not set, falling back to REDIS_HOST/REDIS_PORT');
  const connection: { host: string; port: number; password?: string; username?: string; tls?: Record<string, unknown> } = {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10)
  };
  
  if (process.env.REDIS_PASSWORD) {
    connection.password = process.env.REDIS_PASSWORD;
  }
  if (process.env.REDIS_USERNAME) {
    connection.username = process.env.REDIS_USERNAME;
  }
  if (useTlsFlag) {
    connection.tls = {};
  }
  
  return connection;
}

// Lazy initialization - get connection when needed
let redisConnection: string | { host: string; port: number; password?: string } | null = null;

function getRedisConnectionLazy() {
  if (!redisConnection) {
    redisConnection = getRedisConnection();
    logger.info('🔌 BullMQ Redis connection configured', {
      hasUrl: !!process.env.REDIS_URL,
      hasHost: !!process.env.REDIS_HOST
    });
  }
  return redisConnection;
}

// Queue options - use lazy initialization with optimized connection settings
const getQueueOptions = (): QueueOptions => {
  const connection = getRedisConnectionLazy();
  
  // BullMQ ConnectionOptions accepts string (URL) or object with basic Redis connection properties
  // Advanced ioredis options are handled internally by BullMQ
  const connectionOptions: ConnectionOptions = connection as ConnectionOptions;
  
  return {
    connection: connectionOptions,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 2000
      },
      // Aggressive cleanup for 1GB Redis: Reduce retention to prevent OOM
      removeOnComplete: {
        age: 6 * 3600, // Keep completed jobs for 6 hours (reduced from 24h)
        count: 500 // Keep last 500 completed jobs (reduced from 1000)
      },
      removeOnFail: {
        age: 24 * 3600 // Keep failed jobs for 24 hours (reduced from 7 days)
      }
    }
    // Note: lockDuration, lockRenewTime, stalledInterval, maxStalledCount
    // are WorkerOptions, not QueueOptions. They're configured in chatQueueWorker.ts
  };
};

// Chat processing queue - lazy initialization
let _chatQueue: Queue<ChatJobData, ChatJobResult> | null = null;
let _priorityChatQueue: Queue<ChatJobData, ChatJobResult> | null = null;

export function getChatQueue(): Queue<ChatJobData, ChatJobResult> {
  if (!_chatQueue) {
    _chatQueue = new Queue('chat-processing', getQueueOptions());
    logger.info('✅ Chat queue initialized');
  }
  return _chatQueue;
}

export function getPriorityChatQueue(): Queue<ChatJobData, ChatJobResult> {
  if (!_priorityChatQueue) {
    _priorityChatQueue = new Queue('chat-processing-priority', {
      ...getQueueOptions(),
      defaultJobOptions: {
        ...getQueueOptions().defaultJobOptions,
        priority: 10 // Higher priority
      }
    });
    logger.info('✅ Priority chat queue initialized');
  }
  return _priorityChatQueue;
}

// Export for backward compatibility (lazy getters)
export const chatQueue = getChatQueue();
export const priorityChatQueue = getPriorityChatQueue();

/**
 * Job data interface for chat processing
 */
export interface ChatJobData {
  sessionId: string;
  messageIndex: string | number; // Message index with timestamp for uniqueness (e.g., "1-1234567890" or 1)
  message: string;
  userId: string;
  tenantId?: string;
  searchOptions?: {
    tenantId?: string;
    docId?: string;
    maxResults?: number;
    minScore?: number;
    searchType?: 'vector' | 'text' | 'hybrid';
    displayLimit?: number;
    llmLimit?: number;
    model?: string;
  };
  searchMode?: 'all' | 'document' | 'web';
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>;
}

/**
 * Job result interface
 */
export interface ChatJobResult {
  success: boolean;
  response?: {
    text: string;
    model: string;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
    sources?: any[];
    documentMatches?: any[];
    llmContextChunkIds?: string[];
    similarFiles?: any[];
    processingInfo?: any;
    multiLoopResults?: any;
  };
  error?: string;
  routingDecision?: string | {
    needsRAG?: boolean;
    needsWeb?: boolean;
    useMemory?: boolean;
    confidence?: number;
    reasoning?: string;
  };
}

// Module-level lock to prevent concurrent cleanup calls
const cleanupLock = { isRunning: false };

/**
 * Handle Redis OOM errors gracefully
 * Wraps BullMQ operations to catch OOM errors and provide fallback behavior
 */
async function handleRedisOOMError(error: any, operation: string): Promise<void> {
  const errorMessage = error?.message || String(error) || '';
  // Only check for actual OOM error patterns - 'maxmemory' check was too broad and caused false positives
  const isOOMError = errorMessage.includes('OOM') || 
                     errorMessage.includes('bigredis-max-ram') ||
                     errorMessage.includes('command not allowed when used RAM');
  
  if (isOOMError) {
    // Get current memory info to log actual values when OOM occurs
    let memoryInfo = null;
    try {
      const { getRedisMemoryInfo } = await import('./redisMemoryMonitor');
      memoryInfo = await getRedisMemoryInfo();
    } catch (importError) {
      // Ignore import errors
    }
    
    logger.error(`❌ Redis OOM error during ${operation}:`, {
      error: errorMessage,
      operation,
      ...(memoryInfo ? {
        memoryDetails: {
          usedMemory: memoryInfo.usedMemoryHuman,
          usedMemoryRss: memoryInfo.usedMemoryRssHuman,
          maxMemory: memoryInfo.maxMemoryHuman,
          usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`,
          usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`,
          memFragmentationRatio: memoryInfo.memFragmentationRatio?.toFixed(2),
          peakMemory: memoryInfo.usedMemoryPeakHuman
        }
      } : {}),
      suggestion: 'Redis memory limit reached. Consider: 1) Upgrading Redis plan, 2) Running cleanup, 3) Reducing job retention'
    });
    
    // Only trigger cleanup if we're not already in cleanup (prevent infinite loop)
    // The cleanupLock check in cleanupOldJobs will prevent recursive calls
    if (operation !== 'cleanupOldJobs') {
      // Trigger cleanup in background (don't await - non-blocking)
      // The cleanup function itself will prevent concurrent calls
      cleanupOldJobs().catch(err => {
        // Don't log error if it's another OOM (would create spam)
        const errMsg = err?.message || String(err) || '';
        // Only check for actual OOM patterns - removed 'maxmemory' check to prevent false positives
        const isOOM = errMsg.includes('OOM') || 
                      errMsg.includes('bigredis-max-ram') ||
                      errMsg.includes('command not allowed when used RAM');
        if (!isOOM) {
          logger.debug('Cleanup triggered after OOM failed (non-OOM error):', errMsg.substring(0, 100));
        }
      });
    }
  }
}

/**
 * Enqueue a chat message for processing
 * 
 * Job ID format: sessionId-messageIndex
 * - messageIndex can be a number (1, 2, 3...) or string with timestamp ("1-1234567890")
 * - Timestamp component ensures uniqueness and prevents race conditions
 */
export async function enqueueChatMessage(
  data: ChatJobData,
  priority: boolean = false
): Promise<Job<ChatJobData, ChatJobResult>> {
  const queue = priority ? getPriorityChatQueue() : getChatQueue();
  
  // Create unique job ID: sessionId-messageIndex
  // If messageIndex is a string with timestamp, use it as-is
  // If it's a number, convert to string
  const messageIndexStr = typeof data.messageIndex === 'string' 
    ? data.messageIndex 
    : String(data.messageIndex);
  const jobId = `${data.sessionId}-${messageIndexStr}`;
  
  try {
    const job = await queue.add(
      'process-chat',
      data,
      {
        jobId, // Use sessionId-messageIndex as unique job ID
        priority: priority ? 10 : 1,
        // Aggressive cleanup for 1GB Redis
        removeOnComplete: {
          age: 6 * 3600, // 6 hours (reduced from 24h)
          count: 500 // 500 jobs (reduced from 1000)
        }
      }
    );
    
    logger.info('📥 Chat message enqueued:', {
      jobId: job.id,
      sessionId: data.sessionId,
      messageIndex: data.messageIndex,
      priority,
      queue: priority ? 'priority' : 'standard'
    });
    
    return job;
  } catch (error: any) {
    // Don't await - log OOM error in background, but don't delay the error throw
    handleRedisOOMError(error, 'enqueueChatMessage').catch(() => {
      // Ignore errors in OOM logging
    });
    // Re-throw to let caller handle (enqueue is critical, can't use fallback)
    throw error;
  }
}

/**
 * Get job status with enhanced error handling and stall detection
 */
export async function getJobStatus(jobId: string): Promise<{
  id: string;
  state: string;
  progress?: number;
  result?: ChatJobResult;
  error?: string;
  createdAt?: Date;
  processedAt?: Date;
  finishedAt?: Date;
  delayed?: boolean;
  stalled?: boolean;
  waitTime?: number;
  estimatedCompletion?: Date;
} | null> {
  try {
    // Check both queues
    let job = await getChatQueue().getJob(jobId);
    let queue = getChatQueue();
    if (!job) {
      job = await getPriorityChatQueue().getJob(jobId);
      queue = getPriorityChatQueue();
    }
    
    if (!job) {
      return null;
    }
    
    const state = await job.getState();
    const progress = job.progress as number;
    let result = job.returnvalue as ChatJobResult | undefined;
    const failedReason = job.failedReason;
    
    // CRITICAL FIX: If job is "active" but has a result, treat it as completed
    // This handles cases where Redis OOM prevents state update but job actually completed
    if (state === 'active' && result && result.success) {
      logger.warn('⚠️ Job has result but state is still "active" - treating as completed (likely Redis OOM prevented state update)', {
        jobId,
        hasResult: !!result,
        resultSuccess: result.success
      });
      // Force state to "completed" for response
      const finalState = 'completed';
      return {
        id: job.id!,
        state: finalState,
        progress: 100, // Force to 100% since it has a result
        result,
        error: undefined,
        createdAt: new Date(job.timestamp),
        processedAt: job.processedOn ? new Date(job.processedOn) : undefined,
        finishedAt: job.finishedOn ? new Date(job.finishedOn) : new Date(), // Use current time if finishedOn missing
        delayed: false,
        stalled: false,
        waitTime: undefined,
        estimatedCompletion: undefined
      };
    }
    
    // Check if job is stalled (active but hasn't updated in a while)
    let stalled: boolean | undefined = undefined;
    let waitTime: number | undefined;
    let estimatedCompletion: Date | undefined;
    
    if (state === 'active' && job.processedOn) {
      const timeSinceProcessed = Date.now() - job.processedOn;
      const STALL_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
      stalled = timeSinceProcessed > STALL_THRESHOLD_MS;
      
      // CRITICAL FIX: If job has been active for a long time, check if result exists in DB
      // This handles cases where job completed but Redis state wasn't updated
      if (stalled && timeSinceProcessed > 10 * 60 * 1000) { // 10 minutes
        try {
          // Try to get result from job.returnvalue (might be available even if state is wrong)
          const staleResult = job.returnvalue as ChatJobResult | undefined;
          if (staleResult && staleResult.success) {
            logger.warn('⚠️ Stalled job has result - treating as completed (Redis state sync issue)', {
              jobId,
              timeSinceProcessed: Math.round(timeSinceProcessed / 1000),
              hasResult: !!staleResult
            });
            return {
              id: job.id!,
              state: 'completed',
              progress: 100,
              result: staleResult,
              error: undefined,
              createdAt: new Date(job.timestamp),
              processedAt: job.processedOn ? new Date(job.processedOn) : undefined,
              finishedAt: new Date(),
              delayed: false,
              stalled: false,
              waitTime: undefined,
              estimatedCompletion: undefined
            };
          }
        } catch (checkError) {
          logger.debug('Could not check stale result:', checkError);
        }
      }
      
      if (stalled) {
        logger.warn('Job appears stalled:', {
          jobId,
          timeSinceProcessed: Math.round(timeSinceProcessed / 1000),
          progress
        });
      }
    }
    
    if (state === 'waiting' || state === 'delayed') {
      waitTime = Date.now() - job.timestamp;
      
      // Estimate completion based on average processing time (if we have metrics)
      // Default estimate: 2 minutes for waiting jobs
      const estimatedProcessingTime = 2 * 60 * 1000;
      estimatedCompletion = new Date(Date.now() + estimatedProcessingTime);
    }
    
    // Check if job is delayed (scheduled for future)
    const delayed: boolean = state === 'delayed' || (!!job.opts?.delay && job.opts.delay > 0);
    
    return {
      id: job.id!,
      state,
      progress,
      result,
      error: failedReason,
      createdAt: new Date(job.timestamp),
      processedAt: job.processedOn ? new Date(job.processedOn) : undefined,
      finishedAt: job.finishedOn ? new Date(job.finishedOn) : undefined,
      delayed,
      stalled,
      waitTime,
      estimatedCompletion
    };
  } catch (error: any) {
    // Don't await - log OOM error in background, but don't delay the response
    handleRedisOOMError(error, 'getJobStatus').catch(() => {
      // Ignore errors in OOM logging
    });
    // Return null on OOM (job status unavailable, but don't crash)
    logger.warn('⚠️ Failed to get job status due to Redis error, returning null');
    return null;
  }
}

/**
 * Clean up old jobs (aggressive cleanup for 1GB Redis)
 * Removes old completed/failed jobs to prevent OOM
 * Handles OOM gracefully by trying smaller batches
 */
export async function cleanupOldJobs(): Promise<{
  completedRemoved: number;
  failedRemoved: number;
  totalRemoved: number;
}> {
  // Prevent concurrent cleanup calls (thread-safe check)
  if (cleanupLock.isRunning) {
    logger.debug('⚠️ Cleanup already in progress, skipping duplicate call');
    return { completedRemoved: 0, failedRemoved: 0, totalRemoved: 0 };
  }
  
  cleanupLock.isRunning = true;
  let completedRemoved = 0;
  let failedRemoved = 0;
  
  try {
    // Try normal aggressive cleanup first
    try {
      const completedCleanup1 = await getChatQueue().clean(6 * 3600 * 1000, 500, 'completed');
      const completedCleanup2 = await getPriorityChatQueue().clean(6 * 3600 * 1000, 500, 'completed');
      const failedCleanup1 = await getChatQueue().clean(24 * 3600 * 1000, 100, 'failed');
      const failedCleanup2 = await getPriorityChatQueue().clean(24 * 3600 * 1000, 100, 'failed');
      
      completedRemoved = (completedCleanup1?.length || 0) + (completedCleanup2?.length || 0);
      failedRemoved = (failedCleanup1?.length || 0) + (failedCleanup2?.length || 0);
      
      if (completedRemoved + failedRemoved > 0) {
        logger.info('✅ Cleaned up old queue jobs:', {
          completedRemoved,
          failedRemoved,
          totalRemoved: completedRemoved + failedRemoved
        });
      }
    } catch (error: any) {
      const errorMessage = error?.message || String(error) || '';
      // Only check for actual OOM error patterns - 'maxmemory' check was too broad and caused false positives
      const isOOMError = errorMessage.includes('OOM') || 
                         errorMessage.includes('bigredis-max-ram') ||
                         errorMessage.includes('command not allowed when used RAM');
      
      if (isOOMError) {
        // Redis is completely full - try ULTRA aggressive cleanup with smaller batches
        logger.warn('⚠️ Redis OOM during cleanup - trying ultra-aggressive cleanup with smaller batches');
        
        try {
          // Ultra-aggressive: Remove jobs older than 1 hour (completed) and 6 hours (failed)
          // Use smaller batch sizes to avoid OOM during cleanup itself
          const completedCleanup1 = await getChatQueue().clean(1 * 3600 * 1000, 100, 'completed');
          const completedCleanup2 = await getPriorityChatQueue().clean(1 * 3600 * 1000, 100, 'completed');
          const failedCleanup1 = await getChatQueue().clean(6 * 3600 * 1000, 50, 'failed');
          const failedCleanup2 = await getPriorityChatQueue().clean(6 * 3600 * 1000, 50, 'failed');
          
          completedRemoved = (completedCleanup1?.length || 0) + (completedCleanup2?.length || 0);
          failedRemoved = (failedCleanup1?.length || 0) + (failedCleanup2?.length || 0);
          
          if (completedRemoved + failedRemoved > 0) {
            logger.warn('⚠️ Ultra-aggressive cleanup completed (Redis was OOM):', {
              completedRemoved,
              failedRemoved,
              totalRemoved: completedRemoved + failedRemoved,
              note: 'Consider upgrading Redis plan or reducing job retention further'
            });
          }
        } catch (retryError: any) {
          // Even ultra-aggressive cleanup failed - Redis is completely locked
          const retryErrorMsg = retryError?.message || String(retryError) || '';
          logger.error('❌ CRITICAL: Even ultra-aggressive cleanup failed - Redis is completely OOM:', {
            error: retryErrorMsg,
            recommendation: 'Immediate action required: 1) Upgrade Redis plan, 2) Manually clear Redis, 3) Reduce job retention to 1 hour'
          });
          
          // Return zero - cleanup couldn't run, but don't throw (graceful degradation)
          return { completedRemoved: 0, failedRemoved: 0, totalRemoved: 0 };
        }
      } else {
        // Non-OOM error - log but don't throw (graceful degradation)
        logger.error('❌ Failed to cleanup old jobs (non-OOM error):', {
          error: errorMessage,
          errorType: error?.name || 'Unknown'
        });
        // Return zero instead of throwing
        return { completedRemoved: 0, failedRemoved: 0, totalRemoved: 0 };
      }
    }
  } finally {
    // Always clear the lock, even if there's an error
    cleanupLock.isRunning = false;
  }
  
  return {
    completedRemoved,
    failedRemoved,
    totalRemoved: completedRemoved + failedRemoved
  };
}

/**
 * Get queue metrics
 */
export async function getQueueMetrics(): Promise<{
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  stalled?: number;
}> {
  const [waiting, active, completed, failed, delayed] = await Promise.all([
    await getChatQueue().getWaitingCount(),
    await getChatQueue().getActiveCount(),
    await getChatQueue().getCompletedCount(),
    await getChatQueue().getFailedCount(),
    await getChatQueue().getDelayedCount()
  ]);
  
  const [priorityWaiting, priorityActive, priorityCompleted, priorityFailed, priorityDelayed] = await Promise.all([
    await getPriorityChatQueue().getWaitingCount(),
    await getPriorityChatQueue().getActiveCount(),
    await getPriorityChatQueue().getCompletedCount(),
    await getPriorityChatQueue().getFailedCount(),
    await getPriorityChatQueue().getDelayedCount()
  ]);
  
  // Get stalled jobs count (jobs that are active but haven't updated in a while)
  let stalled = 0;
  try {
    const standardJobs = await getChatQueue().getJobs(['active'], 0, 100);
    const priorityJobs = await getPriorityChatQueue().getJobs(['active'], 0, 100);
    const allActiveJobs = [...standardJobs, ...priorityJobs];
    
    const now = Date.now();
    const STALL_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
    
    stalled = allActiveJobs.filter(job => {
      const processedOn = job.processedOn;
      if (!processedOn) return false;
      const timeSinceProcessed = now - processedOn;
      return timeSinceProcessed > STALL_THRESHOLD_MS;
    }).length;
  } catch (error) {
    logger.warn('Failed to get stalled jobs count:', error);
  }
  
  return {
    waiting: waiting + priorityWaiting,
    active: active + priorityActive,
    completed: completed + priorityCompleted,
    failed: failed + priorityFailed,
    delayed: delayed + priorityDelayed,
    ...(stalled > 0 ? { stalled } : {})
  };
}

/**
 * Check queue and worker health
 * Returns health status including worker availability
 */
export async function getQueueHealth(): Promise<{
  healthy: boolean;
  queues: {
    standard: { connected: boolean; hasWorkers: boolean };
    priority: { connected: boolean; hasWorkers: boolean };
  };
  metrics: {
    waiting: number;
    active: number;
    delayed: number;
    stalled: number;
    failed: number;
  };
  lastProcessed?: Date;
  issues: string[];
}> {
  const issues: string[] = [];
  let lastProcessed: Date | undefined;
  
  try {
    const metrics = await getQueueMetrics();
    
    // Check if workers are processing jobs
    // Workers are considered healthy if they've processed a job in the last 10 minutes
    try {
      const recentCompleted = await getChatQueue().getJobs(['completed'], 0, 1);
      const priorityCompleted = await getPriorityChatQueue().getJobs(['completed'], 0, 1);
      const allRecent = [...recentCompleted, ...priorityCompleted];
      
      if (allRecent.length > 0) {
        const mostRecent = allRecent.sort((a, b) => 
          (b.finishedOn || 0) - (a.finishedOn || 0)
        )[0];
        if (mostRecent.finishedOn) {
          lastProcessed = new Date(mostRecent.finishedOn);
          const timeSinceLastProcessed = Date.now() - mostRecent.finishedOn;
          const WORKER_IDLE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes
          
          if (timeSinceLastProcessed > WORKER_IDLE_THRESHOLD_MS && metrics.waiting > 0) {
            issues.push(`Workers appear idle - last job processed ${Math.round(timeSinceLastProcessed / 1000 / 60)} minutes ago`);
          }
        }
      } else if (metrics.waiting > 0) {
        issues.push('No completed jobs found but jobs are waiting - workers may not be running');
      }
    } catch (error) {
      logger.warn('Failed to check last processed time:', error);
    }
    
    // Check for stalled jobs
    if (metrics.stalled && metrics.stalled > 0) {
      issues.push(`${metrics.stalled} job(s) appear stalled (active > 5 minutes)`);
    }
    
    // Check for excessive failed jobs
    if (metrics.failed > 100) {
      issues.push(`High number of failed jobs: ${metrics.failed}`);
    }
    
    // Check for excessive delayed jobs
    if (metrics.delayed > 50) {
      issues.push(`High number of delayed jobs: ${metrics.delayed}`);
    }
    
    // Check queue connectivity
    let standardConnected = false;
    let priorityConnected = false;
    try {
      await getChatQueue().getWaitingCount();
      standardConnected = true;
    } catch (error) {
      issues.push('Standard queue connection issue');
    }
    
    try {
      await getPriorityChatQueue().getWaitingCount();
      priorityConnected = true;
    } catch (error) {
      issues.push('Priority queue connection issue');
    }
    
    // Workers are considered available if jobs are being processed or no jobs waiting
    const hasWorkers = lastProcessed !== undefined || metrics.waiting === 0;
    
    return {
      healthy: issues.length === 0 && standardConnected && priorityConnected,
      queues: {
        standard: { connected: standardConnected, hasWorkers },
        priority: { connected: priorityConnected, hasWorkers }
      },
      metrics: {
        waiting: metrics.waiting,
        active: metrics.active,
        delayed: metrics.delayed || 0,
        stalled: metrics.stalled || 0,
        failed: metrics.failed
      },
      lastProcessed,
      issues
    };
  } catch (error: any) {
    logger.error('Failed to get queue health:', error);
    return {
      healthy: false,
      queues: {
        standard: { connected: false, hasWorkers: false },
        priority: { connected: false, hasWorkers: false }
      },
      metrics: {
        waiting: 0,
        active: 0,
        delayed: 0,
        stalled: 0,
        failed: 0
      },
      issues: [`Health check failed: ${error.message}`]
    };
  }
}

/**
 * Gracefully close queues
 */
export async function closeQueues(): Promise<void> {
  try {
    if (_chatQueue) {
      await _chatQueue.close();
    }
    if (_priorityChatQueue) {
      await _priorityChatQueue.close();
    }
    logger.info('✅ Queues closed');
  } catch (error) {
    logger.error('❌ Error closing queues:', error);
  }
}

