/**
 * Chat Queue Worker
 * 
 * Processes chat messages from BullMQ queue
 * Handles the full AI chat pipeline asynchronously
 * 
 * Can be run standalone: npm run dev:chat-worker
 */

import 'reflect-metadata';
import { Worker, Job } from 'bullmq';
import { AppDataSource } from '../Database/config/database';
import logger from '../utils/logger';
import { ChatJobData, ChatJobResult } from '../services/queueService';
import { 
  getOrCreateSession,
  getConversationContext,
  saveMessages,
  handleRAGResponse,
  handleMemoryResponse,
  handleWebSearch
} from '../Controllers/helpers/aiChatControllerHelper';
import { analyzeQuery } from '../Controllers/helpers/queryAnalysisHelper';
import { addToQueryHistory } from '../services/memoryService';
import { logQueryTransformation } from '../services/queryTransformationService';
import { ChatSession } from '../Database/models/ChatSession';

// Redis connection configuration (same as queue service) - always return options object
function getRedisConnection(): { host: string; port: number; password?: string; username?: string; tls?: Record<string, unknown> } {
  const redisUrl = process.env.REDIS_URL;
  const useTlsFlag = (process.env.REDIS_TLS || '').toLowerCase() === 'true';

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
      logger.debug('Using REDIS_URL for BullMQ worker connection', {
        host: conn.host,
        port: conn.port,
        tls: !!conn.tls
      });
      return conn;
    } catch (err) {
      logger.warn('⚠️ Failed to parse REDIS_URL for worker; falling back to env host/port', err);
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

// Lazy initialization - workers created in startChatWorkers()
let standardWorker: Worker<ChatJobData, ChatJobResult> | null = null;
let priorityWorker: Worker<ChatJobData, ChatJobResult> | null = null;

function getWorkerOptions() {
  const redisConnection = getRedisConnection();
  logger.info('🔌 BullMQ Worker Redis connection configured', {
    host: (redisConnection as any).host,
    port: (redisConnection as any).port,
    tls: !!(redisConnection as any).tls
  });
  
  return {
    connection: redisConnection as any, // BullMQ accepts string or object
    concurrency: parseInt(process.env.CHAT_QUEUE_CONCURRENCY || '5', 10), // Process 5 jobs concurrently
    limiter: {
      max: 10, // Max 10 jobs per interval
      duration: 1000 // Per second
    },
    // Stall detection: mark jobs as stalled if they don't update for 5 minutes
    stalledInterval: parseInt(process.env.CHAT_QUEUE_STALLED_INTERVAL || '300000', 10), // 5 minutes default
    maxStalledCount: 2, // Retry stalled jobs up to 2 times
    // Remove stalled jobs after max attempts
    removeOnComplete: {
      age: 24 * 3600, // Keep completed jobs for 24 hours
      count: 1000
    },
    removeOnFail: {
      age: 7 * 24 * 3600 // Keep failed jobs for 7 days
    }
  };
}

/**
 * Process a chat job
 */
async function processChatJob(job: Job<ChatJobData, ChatJobResult>): Promise<ChatJobResult> {
  const startTime = Date.now();
  const { sessionId, messageIndex, message, userId, tenantId, searchOptions = {}, searchMode = 'all' } = job.data;
  
  logger.info('🔄 Processing chat job:', {
    jobId: job.id,
    sessionId,
    messageIndex,
    messagePreview: message.substring(0, 100)
  });
  
  try {
    // Update job progress
    await job.updateProgress(10);
    
    // Step 1: Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      throw new Error('Session not found or could not be created');
    }
    
    await job.updateProgress(20);
    
    // Step 2: Get conversation context
    const { conversationContext, conversationHistory } = await getConversationContext(sessionId, session);
    
    await job.updateProgress(30);
    
    // Step 3: Query Analysis (Layer 1)
    const { routingDecision, querySpec } = await analyzeQuery(
      message,
      sessionId,
      conversationContext,
      conversationHistory
    );
    
    await job.updateProgress(40);
    
    logger.debug('QuerySpec generated:', {
      intent: querySpec.intent,
      confidence: querySpec.confidence,
      routingDecision: querySpec.routing_decision
    });
    
    // Step 4: Route to appropriate handler
    let response: any;
    let usedRAG = false;
    let retrievedDocIds: string[] = [];
    
    await job.updateProgress(50);
    
    if (searchMode === 'web') {
      logger.info('Using web search (explicitly requested)');
      response = await handleWebSearch(
        message,
        sessionId,
        conversationHistory || [],
        { userId, tenantId },
        searchOptions
      );
    } else if (routingDecision.useMemory && !routingDecision.needsExternalRAG) {
      // Memory-based response
      response = await handleMemoryResponse(
        message,
        sessionId,
        routingDecision,
        querySpec,
        conversationHistory || [],
        { userId, tenantId }
      );
      retrievedDocIds = response.sources?.map((s: any) => s.doc_id).filter(Boolean) || [];
    } else {
      // RAG-based response
      usedRAG = true;
      response = await handleRAGResponse(
        message,
        querySpec,
        routingDecision,
        session,
        conversationHistory || [],
        { userId, tenantId },
        searchOptions,
        searchMode
      );
      retrievedDocIds = response.documentMatches?.map((d: any) => d.doc_id || '').filter(Boolean) || [];
    }
    
    await job.updateProgress(70);
    
    // Step 5: Update query history in memory
    if (sessionId) {
      try {
        let documentsUsed: Array<{
          docId: string;
          docName: string;
          chunkIds: string[];
          pageNumbers?: number[];
          scores?: number[];
        }> | undefined;
        
        let sourcesForHistory: Array<{
          doc_id: string;
          original_file_name: string;
          chunk_id: string;
          page_number?: number;
        }> | undefined;

        if (response.sources && response.sources.length > 0) {
          sourcesForHistory = response.sources.map((source: any) => ({
            doc_id: source.doc_id || '',
            original_file_name: source.original_file_name || 'Unknown',
            chunk_id: source.chunk_id || '',
            page_number: source.page_number
          }));

          const docMap = new Map<string, {
            docId: string;
            docName: string;
            chunkIds: string[];
            pageNumbers: number[];
            scores: number[];
          }>();

          const llmChunkIds = new Set(response.llmContextChunkIds || []);

          for (const source of response.sources) {
            const docId = source.doc_id;
            const chunkId = source.chunk_id;
            
            if (!docId || !chunkId || !llmChunkIds.has(chunkId)) {
              continue;
            }

            if (!docMap.has(docId)) {
              docMap.set(docId, {
                docId,
                docName: source.original_file_name || 'Unknown',
                chunkIds: [],
                pageNumbers: [],
                scores: []
              });
            }

            const docEntry = docMap.get(docId)!;
            if (!docEntry.chunkIds.includes(chunkId)) {
              docEntry.chunkIds.push(chunkId);
              if (source.page_number !== undefined && source.page_number !== null) {
                docEntry.pageNumbers.push(source.page_number);
              }
              if (source.score !== undefined && source.score !== null) {
                docEntry.scores.push(source.score);
              }
            }
          }

          documentsUsed = Array.from(docMap.values());
        }

        await addToQueryHistory(
          sessionId,
          message,
          response.text,
          usedRAG,
          retrievedDocIds,
          documentsUsed,
          sourcesForHistory
        );
      } catch (error) {
        logger.warn('Failed to update query history:', error);
      }
    }
    
    await job.updateProgress(80);
    
    // Step 6: Log query transformation
    const topDocIds = (response.sources || []).slice(0, 5).map((s: any) => s.doc_id).filter(Boolean) || [];
    const topDocNames = (response.sources || []).slice(0, 5).map((s: any) => s.original_file_name || 'Unknown') || [];
    
    logQueryTransformation({
      timestamp: new Date(),
      raw_query: message,
      conversation_context: conversationContext || {},
      query_spec: querySpec,
      retrieval_outcome: {
        results_count: (response.sources || []).length,
        top_score: response.sources?.[0]?.score,
        top_doc_ids: topDocIds,
        top_doc_names: topDocNames
      }
    });
    
    await job.updateProgress(90);
    
    // Step 7: Save messages to database
    await saveMessages(
      session,
      message,
      response,
      userId,
      searchOptions
    );
    
    await job.updateProgress(100);
    
    const processingTime = Date.now() - startTime;
    logger.info('✅ Chat job completed:', {
      jobId: job.id,
      sessionId,
      messageIndex,
      processingTime
    });
    
    // Return result
    return {
      success: true,
      response: {
        text: response.text,
        model: response.model,
        usage: response.usage,
        sources: response.sources,
        documentMatches: response.documentMatches,
        llmContextChunkIds: response.llmContextChunkIds,
        similarFiles: response.similarFiles,
        processingInfo: response.processingInfo,
        multiLoopResults: response.multiLoopResults
      },
      routingDecision: typeof querySpec.routing_decision === 'string' 
        ? querySpec.routing_decision 
        : (querySpec.routing_decision?.reasoning || JSON.stringify(querySpec.routing_decision) || 'RAG')
    };
  } catch (error: any) {
    const processingTime = Date.now() - startTime;
    logger.error('❌ Chat job failed:', {
      jobId: job.id,
      sessionId,
      messageIndex,
      error: error.message,
      stack: error.stack,
      processingTime
    });
    
    return {
      success: false,
      error: error.message || 'Unknown error occurred'
    };
  }
}

// Worker event handlers - set up in startChatWorkers
function setupWorkerEventHandlers() {
  if (standardWorker) {
    standardWorker.on('completed', (job: Job<ChatJobData, ChatJobResult>) => {
      const processingTime = job.finishedOn && job.processedOn 
        ? job.finishedOn - job.processedOn 
        : undefined;
      logger.info('✅ Standard worker job completed:', {
        jobId: job.id,
        sessionId: job.data.sessionId,
        messageIndex: job.data.messageIndex,
        processingTimeMs: processingTime
      });
    });

    standardWorker.on('failed', (job: Job<ChatJobData, ChatJobResult> | undefined, err: Error) => {
      logger.error('❌ Standard worker job failed:', {
        jobId: job?.id,
        sessionId: job?.data.sessionId,
        messageIndex: job?.data.messageIndex,
        error: err.message,
        stack: err.stack,
        attemptsMade: job?.attemptsMade,
        attemptsRemaining: job?.opts?.attempts ? job.opts.attempts - (job.attemptsMade || 0) : 0
      });
    });

    standardWorker.on('stalled', (jobId: string) => {
      logger.warn('⚠️ Standard worker job stalled:', {
        jobId,
        message: 'Job appears to be stuck and will be retried'
      });
    });

    standardWorker.on('error', (err: Error) => {
      logger.error('❌ Standard worker error:', {
        error: err.message,
        stack: err.stack
      });
    });

    standardWorker.on('active', (job: Job<ChatJobData, ChatJobResult>) => {
      logger.debug('🔄 Standard worker job started:', {
        jobId: job.id,
        sessionId: job.data.sessionId,
        messageIndex: job.data.messageIndex
      });
    });
  }

  if (priorityWorker) {
    priorityWorker.on('completed', (job: Job<ChatJobData, ChatJobResult>) => {
      const processingTime = job.finishedOn && job.processedOn 
        ? job.finishedOn - job.processedOn 
        : undefined;
      logger.info('✅ Priority worker job completed:', {
        jobId: job.id,
        sessionId: job.data.sessionId,
        messageIndex: job.data.messageIndex,
        processingTimeMs: processingTime
      });
    });

    priorityWorker.on('failed', (job: Job<ChatJobData, ChatJobResult> | undefined, err: Error) => {
      logger.error('❌ Priority worker job failed:', {
        jobId: job?.id,
        sessionId: job?.data.sessionId,
        messageIndex: job?.data.messageIndex,
        error: err.message,
        stack: err.stack,
        attemptsMade: job?.attemptsMade,
        attemptsRemaining: job?.opts?.attempts ? job.opts.attempts - (job.attemptsMade || 0) : 0
      });
    });

    priorityWorker.on('stalled', (jobId: string) => {
      logger.warn('⚠️ Priority worker job stalled:', {
        jobId,
        message: 'Job appears to be stuck and will be retried'
      });
    });

    priorityWorker.on('error', (err: Error) => {
      logger.error('❌ Priority worker error:', {
        error: err.message,
        stack: err.stack
      });
    });

    priorityWorker.on('active', (job: Job<ChatJobData, ChatJobResult>) => {
      logger.debug('🔄 Priority worker job started:', {
        jobId: job.id,
        sessionId: job.data.sessionId,
        messageIndex: job.data.messageIndex
      });
    });
  }
}

/**
 * Check Redis connection before starting workers
 */
async function checkRedisConnection(): Promise<boolean> {
  try {
    const redisConnection = getRedisConnection();
    const Redis = await import('redis');
    
    const testClient = Redis.createClient({
      socket: {
        host: (redisConnection as any).host,
        port: (redisConnection as any).port,
        ...((redisConnection as any).tls ? { tls: true } : {})
      },
      ...((redisConnection as any).password ? { password: (redisConnection as any).password } : {}),
      ...((redisConnection as any).username ? { username: (redisConnection as any).username } : {})
    });
    
    testClient.on('error', (err) => {
      logger.warn('Redis test client error:', err);
    });
    
    await testClient.connect();
    await testClient.ping();
    await testClient.quit();
    
    logger.info('✅ Redis connection verified');
    return true;
  } catch (error) {
    logger.error('❌ Redis connection check failed:', error);
    return false;
  }
}

/**
 * Start the workers
 */
export async function startChatWorkers(): Promise<void> {
  logger.info('🚀 Starting chat queue workers...');
  
  // Pre-flight check: Verify Redis connection
  const redisHealthy = await checkRedisConnection();
  if (!redisHealthy) {
    logger.error('❌ Redis connection check failed. Workers may not function correctly.');
    // Don't throw - allow workers to start and fail gracefully if Redis is down
  }
  
  // Initialize database if running standalone
  if (!AppDataSource.isInitialized) {
    try {
      await AppDataSource.initialize();
      logger.info('✅ Database connection established');
    } catch (error) {
      logger.error('❌ Failed to initialize database:', error);
      throw error;
    }
  }
  
  // Create workers (lazy initialization)
  if (!standardWorker) {
    const workerOptions = getWorkerOptions();
    standardWorker = new Worker<ChatJobData, ChatJobResult>(
      'chat-processing',
      processChatJob,
      workerOptions as any
    );
    logger.info('✅ Standard worker created', {
      concurrency: workerOptions.concurrency,
      stalledInterval: workerOptions.stalledInterval
    });
  }
  
  if (!priorityWorker) {
    const workerOptions = getWorkerOptions();
    priorityWorker = new Worker<ChatJobData, ChatJobResult>(
      'chat-processing-priority',
      processChatJob,
      {
        ...workerOptions,
        concurrency: parseInt(process.env.PRIORITY_CHAT_QUEUE_CONCURRENCY || '3', 10)
      } as any
    );
    logger.info('✅ Priority worker created', {
      concurrency: parseInt(process.env.PRIORITY_CHAT_QUEUE_CONCURRENCY || '3', 10),
      stalledInterval: workerOptions.stalledInterval
    });
  }
  
  // Set up event handlers
  setupWorkerEventHandlers();
  
  logger.info('✅ Chat queue workers started');
}

/**
 * Stop the workers gracefully
 */
export async function stopChatWorkers(): Promise<void> {
  logger.info('🛑 Stopping chat queue workers...');
  if (standardWorker) {
    await standardWorker.close();
  }
  if (priorityWorker) {
    await priorityWorker.close();
  }
  
  if (AppDataSource.isInitialized) {
    await AppDataSource.destroy();
    logger.info('✅ Database connection closed');
  }
  
  logger.info('✅ Chat queue workers stopped');
}

// Export workers for graceful shutdown
export { standardWorker, priorityWorker };

// If running standalone, start workers
if (require.main === module) {
  startChatWorkers().catch((error) => {
    logger.error('❌ Failed to start chat workers:', error);
    process.exit(1);
  });
  
  // Graceful shutdown
  process.on('SIGTERM', () => {
    stopChatWorkers().then(() => process.exit(0));
  });
  
  process.on('SIGINT', () => {
    stopChatWorkers().then(() => process.exit(0));
  });
}

