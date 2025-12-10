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

// Queue options - use lazy initialization
const getQueueOptions = (): QueueOptions => {
  const connection = getRedisConnectionLazy();
  return {
    connection: connection as ConnectionOptions,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 2000
      },
      removeOnComplete: {
        age: 24 * 3600, // Keep completed jobs for 24 hours
        count: 1000 // Keep last 1000 completed jobs
      },
      removeOnFail: {
        age: 7 * 24 * 3600 // Keep failed jobs for 7 days
      }
    }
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
  
  const job = await queue.add(
    'process-chat',
    data,
    {
      jobId, // Use sessionId-messageIndex as unique job ID
      priority: priority ? 10 : 1,
      // Remove duplicate jobs if same jobId already exists (prevent duplicates)
      removeOnComplete: {
        age: 24 * 3600,
        count: 1000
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
}

/**
 * Get job status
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
} | null> {
  // Check both queues
  let job = await getChatQueue().getJob(jobId);
  if (!job) {
    job = await getPriorityChatQueue().getJob(jobId);
  }
  
  if (!job) {
    return null;
  }
  
  const state = await job.getState();
  const progress = job.progress as number;
  const result = job.returnvalue as ChatJobResult | undefined;
  const failedReason = job.failedReason;
  
  return {
    id: job.id!,
    state,
    progress,
    result,
    error: failedReason,
    createdAt: new Date(job.timestamp),
    processedAt: job.processedOn ? new Date(job.processedOn) : undefined,
    finishedAt: job.finishedOn ? new Date(job.finishedOn) : undefined
  };
}

/**
 * Clean up old jobs
 */
export async function cleanupOldJobs(): Promise<void> {
  try {
    await getChatQueue().clean(24 * 3600 * 1000, 1000, 'completed');
    await getChatQueue().clean(7 * 24 * 3600 * 1000, 100, 'failed');
    await getPriorityChatQueue().clean(24 * 3600 * 1000, 1000, 'completed');
    await getPriorityChatQueue().clean(7 * 24 * 3600 * 1000, 100, 'failed');
    logger.info('✅ Cleaned up old queue jobs');
  } catch (error) {
    logger.error('❌ Failed to cleanup old jobs:', error);
  }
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
  
  return {
    waiting: waiting + priorityWaiting,
    active: active + priorityActive,
    completed: completed + priorityCompleted,
    failed: failed + priorityFailed,
    delayed: delayed + priorityDelayed
  };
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

