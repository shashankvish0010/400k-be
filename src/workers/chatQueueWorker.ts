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
import { getBullMQConnection } from '../services/redisConnectionFactory';
import {
  getOrCreateSession,
  getConversationContext,
  saveMessages, // Keep for fallback
  handleRAGResponse,
  handleMemoryResponse,
  handleWebSearch
} from '../Controllers/helpers/aiChatControllerHelper';
import { saveMessagesToRedis } from '../services/redisMessageService';
import { analyzeQuery } from '../Controllers/helpers/queryAnalysisHelper';
import { addToQueryHistory } from '../services/memoryService';
import { logQueryTransformation } from '../services/queryTransformationService';
import { validateQuery } from '../services/queryValidationService';
import { preprocessQuery } from '../services/queryModificationGatekeeper';
import { getDefaultModel } from '../utils/modelUtils';
import { ChatSession } from '../Database/models/ChatSession';
import { createProgressCallback, forceFlushProgress, cleanupProgressTracking } from '../services/progressManager';
import { ProgressStep } from '../types/progressTypes';
import { cleanupOldJobs } from '../services/queueService';
import { clearAllCache } from '../services/ragCacheService';
import { getS3BucketForRole } from '../utils/roleBasedConfig';

// Lazy initialization - workers created in startChatWorkers()
let standardWorker: Worker<ChatJobData, ChatJobResult> | null = null;
let priorityWorker: Worker<ChatJobData, ChatJobResult> | null = null;

// Health ping loop handle (cleared on shutdown)
let healthPingInterval: NodeJS.Timeout | null = null;

// Track consecutive Redis connection errors per worker for self-healing
let standardWorkerErrorCount = 0;
let priorityWorkerErrorCount = 0;
const WORKER_RESTART_ERROR_THRESHOLD = parseInt(process.env.WORKER_RESTART_ERROR_THRESHOLD || '5', 10);

function getWorkerOptions() {
  const connection = getBullMQConnection();

  // Lock duration: 15 min to handle long AI + fallback chains
  const lockDuration = parseInt(process.env.CHAT_QUEUE_LOCK_DURATION || '900000', 10);

  // Lock renew time: renew every 60s.
  // MUST be less than keepAlive (10s) × some factor to ensure the lock heartbeat
  // command always reaches Redis before the lock expires. 60s is safe for a 900s lock.
  const lockRenewTime = parseInt(process.env.CHAT_QUEUE_LOCK_RENEW_TIME || '60000', 10);

  return {
    connection,
    concurrency: parseInt(process.env.CHAT_QUEUE_CONCURRENCY || '5', 10),
    limiter: {
      max: 10,
      duration: 1000
    },
    lockDuration,
    lockRenewTime,
    // Stall detection: 20 min — must be longer than the Jina reranking pipeline
    // which takes up to 15 min (≤14 batches × 60 s rate-limit wait between batches).
    // With NORMAL reranking capped at 350 chunks this is now ≤4 batches ≈ 4 min,
    // but we keep the 20 min window as a safe upper bound for exhaustive queries.
    stalledInterval: parseInt(process.env.CHAT_QUEUE_STALLED_INTERVAL || '1200000', 10),
    maxStalledCount: 1, // Fail faster once genuinely stalled (reduced from 2 to 1)
    removeOnComplete: {
      age: 24 * 3600,
      count: 1000
    },
    removeOnFail: {
      age: 7 * 24 * 3600
    }
  };
}

/**
 * Process a chat job
 */
async function processChatJob(job: Job<ChatJobData, ChatJobResult>): Promise<ChatJobResult> {
  const startTime = Date.now();
  const { sessionId, messageIndex, message, userId, tenantId, searchOptions = {}, searchMode = 'all', userRole } = job.data;
  const bucket = getS3BucketForRole(userRole);
  const searchOptionsWithBucket = { ...searchOptions, bucket };

  logger.info('🔄 Processing chat job:', {
    jobId: job.id,
    sessionId,
    messageIndex,
    messagePreview: message.substring(0, 100)
  });

  // Create progress callback for structured progress updates
  const updateProgress = createProgressCallback(job);
  const jobId = job.id;

  try {
    // Step 1: Analyzing query
    await updateProgress({
      percentage: 10,
      step: ProgressStep.ANALYZING,
      message: 'Understanding your question...',
      details: 'Analyzing query intent and extracting key terms'
    });

    // Step 1: Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      throw new Error('Session not found or could not be created');
    }

    // Step 2: Loading context
    await updateProgress({
      percentage: 15,
      step: ProgressStep.CONTEXT,
      message: 'Loading conversation context...',
      details: 'Retrieving previous messages and session data'
    });

    // Step 2: Get conversation context
    const { conversationContext, conversationHistory } = await getConversationContext(sessionId, session);

    // Step 2.5: Validate query (gatekeeper)
    await updateProgress({
      percentage: 20,
      step: ProgressStep.ANALYZING,
      message: 'Validating query...',
      details: 'Checking query validity and permissions'
    });

    // Step 2.5: Validate query (gatekeeper)
    const validationResult = await validateQuery(message);
    if (!validationResult.isValid) {
      logger.info('🚫 Query validation failed, returning validation response:', {
        reason: validationResult.reason,
        category: validationResult.category
      });

      // Return validation response without processing
      const validationResponse = {
        text: validationResult.response || 'I can’t do that in this workspace.',
        model: getDefaultModel(),
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0
        },
        sources: [],
        documentMatches: []
      };

      // Save validation response as a message
      await saveMessages(
        session,
        message,
        validationResponse,
        userId,
        searchOptions
      );

      return {
        success: true,
        response: {
          text: validationResponse.text,
          model: validationResponse.model,
          usage: validationResponse.usage,
          sources: validationResponse.sources,
          documentMatches: validationResponse.documentMatches
        },
        routingDecision: 'validation_failed'
      };
    }

    // Step 3: Query Analysis
    await updateProgress({
      percentage: 25,
      step: ProgressStep.QUERY_ANALYSIS,
      message: 'Analyzing query requirements...',
      details: 'Determining search strategy and routing decision'
    });

    // ✅ GATEKEEPER: Preprocess query to handle modifications
    // This ensures the rest of the system receives a clean, executable query
    const modificationResult = await preprocessQuery(message, conversationHistory || [], sessionId);
    const effectiveQuery = modificationResult.modifiedQuery;

    if (modificationResult.isModification) {
      logger.info('🔄 Gatekeeper: Query modification applied', {
        originalQuery: modificationResult.originalQuery?.substring(0, 100),
        modifiedQuery: effectiveQuery.substring(0, 100),
        modificationType: modificationResult.modificationType,
        confidence: modificationResult.confidence
      });
    }

    // Step 3: Query Analysis (Layer 1) - use effectiveQuery instead of message
    const { routingDecision, querySpec } = await analyzeQuery(
      effectiveQuery,
      sessionId,
      conversationContext,
      conversationHistory
    );

    logger.debug('QuerySpec generated:', {
      intent: querySpec.intent,
      confidence: querySpec.confidence,
      routingDecision: querySpec.routing_decision
    });

    // Step 4: Route to appropriate handler
    let response: any;
    let usedRAG = false;
    let retrievedDocIds: string[] = [];

    if (searchMode === 'web') {
      await updateProgress({
        percentage: 30,
        step: ProgressStep.WEB_SEARCH,
        message: 'Searching the web...',
        details: 'Querying external search engines'
      });

      logger.info('Using web search (explicitly requested)');
      response = await handleWebSearch(
        effectiveQuery,
        sessionId,
        conversationHistory || [],
        { userId, tenantId },
        searchOptionsWithBucket
      );
    } else if (routingDecision.useMemory && !routingDecision.needsExternalRAG) {
      // Memory-based response
      await updateProgress({
        percentage: 30,
        step: ProgressStep.MEMORY,
        message: 'Retrieving from memory...',
        details: 'Searching conversation history and stored context'
      });

      response = await handleMemoryResponse(
        effectiveQuery,
        sessionId,
        routingDecision,
        querySpec,
        conversationHistory || [],
        { userId, tenantId },
        bucket
      );
      retrievedDocIds = response.sources?.map((s: any) => s.doc_id).filter(Boolean) || [];
    } else {
      // RAG-based response
      usedRAG = true;

      await updateProgress({
        percentage: 25,
        step: ProgressStep.RAG_INIT,
        message: 'Initializing document search...',
        details: 'Preparing retrieval strategy'
      });

      // Call handleRAGResponse with progress callback - chain of thoughts will handle progress updates
      response = await handleRAGResponse(
        effectiveQuery,
        querySpec,
        routingDecision,
        session,
        conversationHistory || [],
        { userId, tenantId },
        searchOptionsWithBucket,
        searchMode,
        updateProgress // Pass progress callback for chain of thoughts
      );
      retrievedDocIds = response.documentMatches?.map((d: any) => d.doc_id || '').filter(Boolean) || [];
    }

    await updateProgress({
      percentage: 85,
      step: ProgressStep.FINALIZING,
      message: 'Finalizing response...',
      details: 'Saving results and updating memory'
    });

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
          effectiveQuery,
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

    await updateProgress({
      percentage: 90,
      step: ProgressStep.SAVING,
      message: 'Saving conversation...',
      details: 'Storing messages and updating session'
    });

    // Step 6: Log query transformation
    const topDocIds = (response.sources || []).slice(0, 5).map((s: any) => s.doc_id).filter(Boolean) || [];
    const topDocNames = (response.sources || []).slice(0, 5).map((s: any) => s.original_file_name || 'Unknown') || [];

    logQueryTransformation({
      timestamp: new Date(),
      raw_query: effectiveQuery,
      conversation_context: conversationContext || {},
      query_spec: querySpec,
      retrieval_outcome: {
        results_count: (response.sources || []).length,
        top_score: response.sources?.[0]?.score,
        top_doc_ids: topDocIds,
        top_doc_names: topDocNames
      }
    });

    // Query transformation logging is non-blocking, no progress update needed

    // Step 7: Save messages to Redis (fast, non-blocking) - write-behind caching pattern
    // This reduces response time by ~5-6 seconds (no DB blocking)
    // Messages will be batch flushed to DB every 15 minutes by cron job
    try {
      await saveMessagesToRedis(
        sessionId,
        message,
        response,
        userId,
        searchOptions,
        session
      );
      logger.debug('✅ Messages saved to Redis (will be flushed to DB in batch)');
    } catch (redisError) {
      // Fallback to direct DB save if Redis fails
      logger.warn('⚠️ Failed to save messages to Redis, falling back to direct DB save:', {
        error: redisError instanceof Error ? redisError.message : String(redisError)
      });
      await saveMessages(
        session,
        message,
        response,
        userId,
        searchOptions
      );
    }

    // CRITICAL: Build result BEFORE final progress update
    // This ensures result is available even if progress update fails
    const jobResult: ChatJobResult = {
      success: true,
      response: {
        text: response.text,
        model: response.model,
        usage: response.usage,
        sources: response.sources,
        groupedSources: response.groupedSources,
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

    // Try to update progress to 100%, but don't let failure prevent completion
    try {
      // Try to update progress to 100%, but don't let failure prevent completion
      try {
        await updateProgress({
          percentage: 100,
          step: ProgressStep.COMPLETE,
          message: 'Response ready!',
          details: 'Processing complete'
        });
      } catch (progressError: any) {
        // Log but don't throw - job result is ready, completion is more important than progress
        logger.warn('⚠️ Failed to update progress to 100%, but job is complete:', {
          jobId: job.id,
          error: progressError?.message || String(progressError)
        });
      }
    } catch (progressError: any) {
      // Log but don't throw - job result is ready, completion is more important than progress
      logger.warn('⚠️ Failed to update progress to 100%, but job is complete:', {
        jobId: job.id,
        error: progressError?.message || String(progressError)
      });
    }

    const processingTime = Date.now() - startTime;
    logger.info('✅ Chat job completed:', {
      jobId: job.id,
      sessionId,
      messageIndex,
      processingTime,
      hasResult: !!jobResult
    });

    // CRITICAL: Always return result, even if progress update failed
    // BullMQ will mark job as completed when this return executes
    return jobResult;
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

    standardWorker.on('failed', (job: Job<ChatJobData, ChatJobResult> | undefined, err: Error | any) => {
      // Safely extract error information
      const errorMessage = err?.message || err?.toString() || String(err) || 'Unknown error';
      const errorStack = err?.stack || 'No stack trace available';
      const errorName = err?.name || err?.constructor?.name || 'UnknownError';
      const errorType = typeof err;

      // Try to extract additional error properties
      let errorDetails: any = {};
      if (err && typeof err === 'object') {
        try {
          // Get all enumerable and non-enumerable properties
          errorDetails = {
            ...Object.getOwnPropertyNames(err).reduce((acc, key) => {
              try {
                acc[key] = String(err[key]).substring(0, 500); // Limit length
              } catch {
                acc[key] = '[Unable to serialize]';
              }
              return acc;
            }, {} as Record<string, string>)
          };
        } catch {
          // If serialization fails, just use basic info
        }
      }

      logger.error('❌ Standard worker job failed:', {
        jobId: job?.id,
        sessionId: job?.data?.sessionId,
        error: errorMessage,
        stack: errorStack,
        attemptsMade: job?.attemptsMade || 0
      });
    });

    standardWorker.on('stalled', (jobId: string) => {
      logger.warn('⚠️ Standard worker job stalled:', { jobId });
    });

    standardWorker.on('error', (err: Error | any) => {
      if (!err) {
        logger.error('❌ Standard worker error: No error object provided');
        return;
      }

      const errorMessage = err?.message || err?.toString() || 'Unknown error';
      const errorStack = err?.stack;

      logger.error(`❌ Standard worker error: ${errorMessage}`, {
        error: errorMessage,
        stack: errorStack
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

    priorityWorker.on('failed', (job: Job<ChatJobData, ChatJobResult> | undefined, err: Error | any) => {
      // Safely extract error information
      const errorMessage = err?.message || err?.toString() || String(err) || 'Unknown error';
      const errorStack = err?.stack || 'No stack trace available';
      const errorName = err?.name || err?.constructor?.name || 'UnknownError';
      const errorType = typeof err;

      // Try to extract additional error properties
      let errorDetails: any = {};
      if (err && typeof err === 'object') {
        try {
          errorDetails = {
            ...Object.getOwnPropertyNames(err).reduce((acc, key) => {
              try {
                acc[key] = String(err[key]).substring(0, 500); // Limit length
              } catch {
                acc[key] = '[Unable to serialize]';
              }
              return acc;
            }, {} as Record<string, string>)
          };
        } catch {
          // If serialization fails, just use basic info
        }
      }

      logger.error('❌ Priority worker job failed:', {
        jobId: job?.id,
        sessionId: job?.data?.sessionId,
        error: errorMessage,
        stack: errorStack,
        attemptsMade: job?.attemptsMade || 0
      });
    });

    priorityWorker.on('stalled', (jobId: string) => {
      logger.warn('⚠️ Priority worker job stalled:', { jobId });
    });

    priorityWorker.on('error', (err: Error | any) => {
      // Handle case where error might be undefined or null
      if (!err) {
        logger.error('❌ Priority worker error: No error object provided', {
          error: 'Error event fired but no error object was provided',
          errorName: 'UndefinedError',
          errorType: 'undefined',
          redisConnection: {
            host: (getBullMQConnection() as any).host,
            port: (getBullMQConnection() as any).port,
            hasTls: !!(getBullMQConnection() as any).tls
          },
          workerState: priorityWorker?.isRunning() ? 'running' : 'stopped',
          timestamp: new Date().toISOString()
        });
        return;
      }

      // Safely extract error information
      const errorMessage = err?.message || err?.toString() || String(err) || 'Unknown error';
      const errorStack = err?.stack || 'No stack trace available';
      const errorName = err?.name || err?.constructor?.name || 'UnknownError';
      const errorType = typeof err;

      // Get Redis connection info for diagnostics
      const connection = getBullMQConnection();

      // Try to extract additional error properties
      let errorDetails: any = {};
      if (err && typeof err === 'object') {
        try {
          errorDetails = {
            ...Object.getOwnPropertyNames(err).reduce((acc, key) => {
              try {
                const value = err[key];
                if (value !== undefined && value !== null && key !== 'stack') {
                  acc[key] = String(value).substring(0, 500);
                }
              } catch {
                acc[key] = '[Unable to serialize]';
              }
              return acc;
            }, {} as Record<string, string>)
          };
        } catch {
          // If serialization fails, continue with basic info
        }
      }

      // Build comprehensive error message for console
      const errorInfo = {
        error: errorMessage,
        errorName,
        errorType,
        stack: errorStack,
        errorDetails: Object.keys(errorDetails).length > 0 ? errorDetails : undefined,
        redisConnection: {
          host: (connection as any).host,
          port: (connection as any).port,
          hasTls: !!(connection as any).tls,
          hasPassword: !!(connection as any).password,
          hasUsername: !!(connection as any).username
        },
        workerState: priorityWorker?.isRunning() ? 'running' : 'stopped',
        timestamp: new Date().toISOString()
      };

      logger.error(`❌ Priority worker error: ${errorMessage} (${errorName})`, errorInfo);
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
 * Enhanced error serialization helper
 */
function serializeError(err: any): {
  message: string;
  name: string;
  type: string;
  stack?: string;
  details?: Record<string, string>;
} {
  const message = err?.message || err?.toString() || String(err) || 'Unknown error';
  const name = err?.name || err?.constructor?.name || 'UnknownError';
  const type = typeof err;
  const stack = err?.stack;

  let details: Record<string, string> = {};
  if (err && typeof err === 'object') {
    try {
      details = Object.getOwnPropertyNames(err).reduce((acc, key) => {
        try {
          const value = err[key];
          if (value !== undefined && value !== null && key !== 'stack') {
            const strValue = String(value);
            acc[key] = strValue.length > 500 ? strValue.substring(0, 500) + '...' : strValue;
          }
        } catch {
          acc[key] = '[Unable to serialize]';
        }
        return acc;
      }, {} as Record<string, string>);
    } catch {
      // If serialization fails, continue without details
    }
  }

  return {
    message,
    name,
    type,
    stack,
    details: Object.keys(details).length > 0 ? details : undefined
  };
}

/**
 * Check Redis connection before starting workers
 * Uses a timeout to prevent hanging if Redis is unreachable
 */
async function checkRedisConnection(): Promise<boolean> {
  try {
    // Use connection factory to get connection config
    const connection = getBullMQConnection();
    const Redis = await import('redis');

    const testClient = Redis.createClient({
      socket: {
        host: (connection as any).host,
        port: (connection as any).port,
        connectTimeout: 20000, // 20 seconds timeout
        ...((connection as any).tls ? { tls: true } : {})
      },
      ...((connection as any).password ? { password: (connection as any).password } : {}),
      ...((connection as any).username ? { username: (connection as any).username } : {})
    });

    // Suppress error logging for test client (we handle it below)
    testClient.on('error', () => {
      // Silently handle errors - we'll catch them in the try/catch
    });

    // Add timeout wrapper to prevent hanging
    const CONNECTION_CHECK_TIMEOUT = 20000; // 20 seconds
    const connectionPromise = (async () => {
      await testClient.connect();
      await testClient.ping();
      await testClient.quit();
    })();

    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Redis connection check timeout')), CONNECTION_CHECK_TIMEOUT);
    });

    await Promise.race([connectionPromise, timeoutPromise]);

    logger.info('✅ Redis connection verified');
    return true;
  } catch (error: any) {
    const errorMessage = error?.message || String(error) || 'Unknown error';

    // Don't log timeout errors as errors - they're expected if Redis is slow/unreachable
    if (errorMessage.includes('timeout') || errorMessage.includes('Connection timeout')) {
      logger.debug('⚠️ Redis connection check timed out (Redis may be slow or unreachable, but workers will still start)', {
        note: 'Workers will attempt to connect when needed'
      });
    } else {
      logger.warn('⚠️ Redis connection check failed (workers will still start):', {
        error: errorMessage.substring(0, 200)
      });
    }

    // Return false but don't prevent workers from starting
    // Workers will handle connection errors gracefully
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

    // #region agent log
    const connection = workerOptions.connection as any;
    fetch('http://127.0.0.1:7242/ingest/f9b8c661-8485-4ce1-8916-373fc7c339db', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location: 'chatQueueWorker.ts:921', message: 'Creating standard worker with connection options', data: { commandTimeout: connection?.commandTimeout, connectTimeout: connection?.connectTimeout, lazyConnect: connection?.lazyConnect, enableOfflineQueue: connection?.enableOfflineQueue, maxRetriesPerRequest: connection?.maxRetriesPerRequest, hasConnection: !!connection }, timestamp: Date.now(), sessionId: 'debug-session', runId: 'run1', hypothesisId: 'A' }) }).catch(() => { });
    // #endregion

    standardWorker = new Worker<ChatJobData, ChatJobResult>(
      'chat-processing',
      processChatJob,
      workerOptions as any
    );

    // #region agent log
    const workerConnection = (standardWorker as any).connection;
    fetch('http://127.0.0.1:7242/ingest/f9b8c661-8485-4ce1-8916-373fc7c339db', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location: 'chatQueueWorker.ts:928', message: 'Standard worker created - checking actual connection options', data: { hasConnection: !!workerConnection, connectionStatus: workerConnection?.status, optionsCommandTimeout: workerConnection?.options?.commandTimeout, optionsConnectTimeout: workerConnection?.options?.connectTimeout, optionsLazyConnect: workerConnection?.options?.lazyConnect, optionsEnableOfflineQueue: workerConnection?.options?.enableOfflineQueue, optionsMaxRetriesPerRequest: workerConnection?.options?.maxRetriesPerRequest, isReady: workerConnection?.status === 'ready' }, timestamp: Date.now(), sessionId: 'debug-session', runId: 'run1', hypothesisId: 'B' }) }).catch(() => { });
    // #endregion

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

  // ── Self-healing connection error monitoring ────────────────────────────────
  // Track error counts per worker. If a worker exceeds the error threshold,
  // close it and re-create it (self-healing restart). This is the standard
  // SaaS approach used by platforms like Linear, Notion, and Vercel for
  // queue workers behind cloud Redis.

  function attachConnectionMonitor(
    worker: Worker<ChatJobData, ChatJobResult>,
    workerName: string,
    getErrorCount: () => number,
    setErrorCount: (n: number) => void,
    restartWorker: () => Promise<void>
  ): void {
    const connection = (worker as any).connection;
    if (!connection) return;

    let lastErrorLogTime = 0;
    const LOG_THROTTLE_MS = 30000; // Log at most once per 30 s

    connection.on('connect', () => {
      if (getErrorCount() > 0) {
        logger.info(`✅ ${workerName} Redis connection restored`, { previousErrors: getErrorCount() });
      }
      setErrorCount(0); // Reset error counter on successful connect
    });

    connection.on('error', async (err: any) => {
      const errorMessage = err?.message || String(err) || 'Unknown Redis error';
      const newCount = getErrorCount() + 1;
      setErrorCount(newCount);

      const now = Date.now();
      const shouldLog = (now - lastErrorLogTime) >= LOG_THROTTLE_MS;
      if (shouldLog) {
        lastErrorLogTime = now;
        logger.warn(`⚠️ ${workerName} Redis connection error #${newCount}/${WORKER_RESTART_ERROR_THRESHOLD}`, {
          error: errorMessage
        });
      }

      // Self-healing: if error count exceeds threshold, restart the worker
      if (newCount >= WORKER_RESTART_ERROR_THRESHOLD) {
        logger.error(`🔁 ${workerName} hit ${newCount} consecutive Redis errors – restarting worker...`, {
          error: errorMessage
        });
        setErrorCount(0);
        try {
          await restartWorker();
        } catch (restartErr: any) {
          logger.error(`❌ ${workerName} failed to self-heal:`, { error: restartErr?.message });
        }
      }
    });
  }

  if (standardWorker) {
    attachConnectionMonitor(
      standardWorker,
      'Standard worker',
      () => standardWorkerErrorCount,
      (n) => { standardWorkerErrorCount = n; },
      async () => {
        if (standardWorker) {
          await standardWorker.close().catch(() => { /* ignore close errors */ });
          standardWorker = null;
        }
        standardWorkerErrorCount = 0;
        const opts = getWorkerOptions();
        standardWorker = new Worker<ChatJobData, ChatJobResult>('chat-processing', processChatJob, opts as any);
        setupWorkerEventHandlers();
        logger.info('✅ Standard worker restarted (self-heal)');
      }
    );
  }

  if (priorityWorker) {
    attachConnectionMonitor(
      priorityWorker,
      'Priority worker',
      () => priorityWorkerErrorCount,
      (n) => { priorityWorkerErrorCount = n; },
      async () => {
        if (priorityWorker) {
          await priorityWorker.close().catch(() => { /* ignore close errors */ });
          priorityWorker = null;
        }
        priorityWorkerErrorCount = 0;
        const opts = getWorkerOptions();
        priorityWorker = new Worker<ChatJobData, ChatJobResult>(
          'chat-processing-priority',
          processChatJob,
          { ...opts, concurrency: parseInt(process.env.PRIORITY_CHAT_QUEUE_CONCURRENCY || '3', 10) } as any
        );
        setupWorkerEventHandlers();
        logger.info('✅ Priority worker restarted (self-heal)');
      }
    );
  }

  // ── Periodic Redis health ping ────────────────────────────────────────────
  // Every 30 seconds, ping Redis through the BullMQ connection to verify
  // the connection is truly alive. This is the same heartbeat technique
  // used by Sidekiq (Ruby), Celery (Python), and BullMQ Pro.
  // It also prevents cloud LB idle-timeout disconnects that keepAlive alone
  // may not cover in all environments.
  const HEALTH_PING_INTERVAL_MS = parseInt(process.env.REDIS_HEALTH_PING_INTERVAL_MS || '30000', 10);

  if (healthPingInterval) {
    clearInterval(healthPingInterval);
  }

  healthPingInterval = setInterval(async () => {
    try {
      // Use the worker's internal connection to send a PING command
      const conn = (standardWorker as any)?.connection ||
        (priorityWorker as any)?.connection;
      if (conn && typeof conn.ping === 'function') {
        await conn.ping();
        logger.debug('💓 Redis health ping OK');
      }
    } catch (pingErr: any) {
      logger.warn('⚠️ Redis health ping failed:', { error: pingErr?.message || String(pingErr) });
    }
  }, HEALTH_PING_INTERVAL_MS);

  // Unref so the ping timer doesn't prevent clean process exit
  if (healthPingInterval.unref) {
    healthPingInterval.unref();
  }

  logger.info('✅ Chat queue workers started', {
    healthPingIntervalMs: HEALTH_PING_INTERVAL_MS,
    workerRestartThreshold: WORKER_RESTART_ERROR_THRESHOLD
  });
}

/**
 * Stop the workers gracefully
 */
export async function stopChatWorkers(): Promise<void> {
  logger.info('🛑 Stopping chat queue workers...');

  // Stop health ping first to prevent reconnect attempts during shutdown
  if (healthPingInterval) {
    clearInterval(healthPingInterval);
    healthPingInterval = null;
    logger.debug('🛑 Redis health ping loop stopped');
  }

  if (standardWorker) {
    await standardWorker.close();
    standardWorker = null;
  }
  if (priorityWorker) {
    await priorityWorker.close();
    priorityWorker = null;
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

