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
import { validateQuery } from '../services/queryValidationService';
import { getDefaultModel } from '../utils/modelUtils';
import { ChatSession } from '../Database/models/ChatSession';
import { createProgressCallback, forceFlushProgress, cleanupProgressTracking } from '../services/progressManager';
import { ProgressStep } from '../types/progressTypes';
import { cleanupOldJobs } from '../services/queueService';
import { clearAllCache } from '../services/ragCacheService';

/**
 * Safely update job progress with OOM error handling
 * Wraps job.updateProgress to catch and handle Redis OOM errors gracefully
 */
async function safeUpdateProgress(
  job: Job<ChatJobData, ChatJobResult>,
  progress: number,
  context?: string
): Promise<void> {
  try {
    await job.updateProgress(progress);
  } catch (error: any) {
    const errorMessage = error?.message || String(error) || '';
    const isOOMError = errorMessage.includes('OOM') || 
                       errorMessage.includes('bigredis-max-ram') ||
                       errorMessage.includes('command not allowed when used RAM');
    
    if (isOOMError) {
      logger.error('❌ Redis OOM during progress update:', {
        error: errorMessage,
        progress,
        context: context || 'unknown',
        jobId: job.id
      });
      // Don't throw - allow job to continue (progress update is non-critical)
      // The job will still complete, just without progress updates
    } else {
      // Re-throw non-OOM errors (might be important)
      throw error;
    }
  }
}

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
  
  // Optimize connection for production
  const connectionOptions: any = {
    ...redisConnection,
    // Connection pool settings (ioredis)
    maxRetriesPerRequest: null, // BullMQ will override this, but set to null to avoid warnings
    enableReadyCheck: true,
    enableOfflineQueue: true, // Queue commands when offline for better resilience
    // Connection reuse
    lazyConnect: false,
    keepAlive: 30000, // 30 seconds
    // Reduce connection overhead (increased timeouts for remote Redis with network latency)
    connectTimeout: 15000, // 15 seconds (increased for remote Redis)
    commandTimeout: 30000, // 10 seconds (increased for network latency - was 5s causing timeouts)
    // Retry configuration with exponential backoff
    retryStrategy: (times: number) => {
      if (times > 5) {
        return null; // Stop retrying
      }
      // Exponential backoff: 200ms, 400ms, 800ms, 1600ms, 3200ms
      return Math.min(200 * Math.pow(2, times - 1), 5000);
    }
  };
  
  return {
    connection: connectionOptions,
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
    // Note: lockDuration, lockRenewTime are WorkerOptions properties (already set above)
    // stalledInterval and maxStalledCount are also WorkerOptions (already set above)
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
    
    const validationResult = await validateQuery(message);
    if (!validationResult.isValid) {
      logger.info('🚫 Query validation failed, returning validation response:', {
        reason: validationResult.reason,
        category: validationResult.category
      });
      
      // Return validation response without processing
      const validationResponse = {
        text: validationResult.response || 'I can\'t do that in this workspace.',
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
    
    // Step 3: Query Analysis (Layer 1)
    const { routingDecision, querySpec } = await analyzeQuery(
      message,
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
        message,
        sessionId,
        conversationHistory || [],
        { userId, tenantId },
        searchOptions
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
      
      await updateProgress({
        percentage: 25,
        step: ProgressStep.RAG_INIT,
        message: 'Initializing document search...',
        details: 'Preparing retrieval strategy'
      });
      
      response = await handleRAGResponse(
        message,
        querySpec,
        routingDecision,
        session,
        conversationHistory || [],
        { userId, tenantId },
        searchOptions,
        searchMode,
        updateProgress // Pass progress callback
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
    
    await updateProgress({
      percentage: 90,
      step: ProgressStep.SAVING,
      message: 'Saving conversation...',
      details: 'Storing messages and updating session'
    });
    
    // Step 6: Log query transformation (non-blocking)
    try {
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
    } catch (error) {
      logger.warn('Failed to log query transformation:', error);
      // Don't throw - this is non-critical
    }
    
    // Step 7: Save messages to database with timeout to prevent hanging
    const SAVE_MESSAGES_TIMEOUT = 30 * 1000; // 30 seconds
    
    try {
      await Promise.race([
        saveMessages(
      session,
      message,
      response,
      userId,
      searchOptions
        ),
        new Promise((_, reject) => 
          setTimeout(() => reject(new Error('saveMessages timeout after 30s')), SAVE_MESSAGES_TIMEOUT)
        )
      ]);
      
      logger.info('✅ Messages saved successfully', {
        jobId: job.id,
        sessionId: session.id
      });
    } catch (error: any) {
      logger.error('❌ Failed to save messages:', {
        jobId: job.id,
        error: error.message,
        sessionId: session.id,
        isTimeout: error.message?.includes('timeout')
      });
      
      // ✅ Don't fail the entire job if saving fails - log and continue
      // The response is already generated, so we can still return it
      // The user will see the response even if saving failed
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
    
    // Force flush any pending progress updates before completion
    if (jobId) {
      try {
        await forceFlushProgress(jobId, job);
      } catch (error) {
        logger.warn('Failed to force flush progress:', error);
        // Don't throw - progress flushing is best effort
      }
    }
    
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
    
    // Clean up progress tracking on error
    if (jobId) {
      cleanupProgressTracking(jobId);
    }
    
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
      
      // ✅ Handle Redis OOM errors
      if (errorMessage.includes('OOM') || errorMessage.includes('maxmemory')) {
        logger.error('❌ Redis OOM detected - triggering emergency cleanup:', {
          error: errorMessage,
          action: 'Cleaning old jobs and cache entries'
        });
        
        // Trigger cleanup of old jobs (non-blocking)
        cleanupOldJobs().catch(cleanupError => {
          logger.error('Failed to cleanup jobs after OOM:', cleanupError);
        });
        
        // Clear old cache entries (non-blocking, non-critical)
        try {
          clearAllCache();
        } catch (cacheError) {
          logger.warn('Failed to clear cache after OOM:', cacheError);
        }
      }
      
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
            host: (getRedisConnection() as any).host,
            port: (getRedisConnection() as any).port,
            hasTls: !!(getRedisConnection() as any).tls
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
      const redisConnection = getRedisConnection();
      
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
          host: (redisConnection as any).host,
          port: (redisConnection as any).port,
          hasTls: !!(redisConnection as any).tls,
          hasPassword: !!(redisConnection as any).password,
          hasUsername: !!(redisConnection as any).username
        },
        workerState: priorityWorker?.isRunning() ? 'running' : 'stopped',
        timestamp: new Date().toISOString()
      };

      // ✅ Handle Redis OOM errors
      if (errorMessage.includes('OOM') || errorMessage.includes('maxmemory')) {
        logger.error('❌ Redis OOM detected - triggering emergency cleanup:', {
          error: errorMessage,
          action: 'Cleaning old jobs and cache entries'
        });
        
        // Trigger cleanup of old jobs (non-blocking)
        cleanupOldJobs().catch(cleanupError => {
          logger.error('Failed to cleanup jobs after OOM:', cleanupError);
        });
        
        // Clear old cache entries (non-blocking, non-critical)
        try {
          clearAllCache();
        } catch (cacheError) {
          logger.warn('Failed to clear cache after OOM:', cacheError);
        }
      }
      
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
  
  // Add connection monitoring for both workers
  if (standardWorker) {
    // Monitor Redis connection state
    const standardConnection = (standardWorker as any).connection;
    if (standardConnection) {
      standardConnection.on('error', (err: any) => {
        logger.error('❌ Standard worker Redis connection error:', {
          error: err?.message || String(err)
        });
      });
    }
  }
  
  if (priorityWorker) {
    // Monitor Redis connection state
    const priorityConnection = (priorityWorker as any).connection;
    if (priorityConnection) {
      priorityConnection.on('error', (err: any) => {
        logger.error('❌ Priority worker Redis connection error:', {
          error: err?.message || String(err)
        });
      });
    }
  }
  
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

