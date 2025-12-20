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
    const isOOMErrorPattern = errorMessage.includes('OOM') || 
                               errorMessage.includes('bigredis-max-ram') ||
                               errorMessage.includes('command not allowed when used RAM');
    
    if (isOOMErrorPattern) {
      // Verify actual memory usage before logging OOM error
      try {
        const { getRedisMemoryInfo } = await import('../services/redisMemoryMonitor');
        const memoryInfo = await getRedisMemoryInfo();
        
        // Only log OOM error if memory usage is actually high (>= 85%)
        if (memoryInfo && memoryInfo.usagePercentRss >= 85) {
          logger.error('❌ Redis OOM during progress update (memory usage high):', {
            error: errorMessage,
            progress,
            context: context || 'unknown',
            jobId: job.id,
            usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`
          });
        } else {
          // Memory is fine, likely a false positive - log at debug level
          logger.debug('Redis progress update failed with OOM-like error, but memory usage is normal (likely false positive):', {
            error: errorMessage,
            progress,
            context: context || 'unknown',
            jobId: job.id
          });
        }
      } catch (memoryCheckError) {
        // Can't verify memory, log at debug level to avoid noise
        logger.debug('Redis progress update failed with OOM-like error (could not verify memory):', {
          error: errorMessage,
          progress,
          context: context || 'unknown',
          jobId: job.id
        });
      }
      // Don't throw - allow job to continue (progress update is non-critical)
      // The job will still complete, just without progress updates
    } else {
      // Re-throw non-OOM errors (might be important)
      throw error;
    }
  }
}

// Lazy initialization - workers created in startChatWorkers()
let standardWorker: Worker<ChatJobData, ChatJobResult> | null = null;
let priorityWorker: Worker<ChatJobData, ChatJobResult> | null = null;

function getWorkerOptions() {
  // Use connection factory for proper ioredis configuration
  const connection = getBullMQConnection();
  
  return {
    connection,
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
  
  try {
    // Update job progress (with OOM error handling)
    await safeUpdateProgress(job, 10, 'initial');
    
    // Step 1: Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      throw new Error('Session not found or could not be created');
    }
    
    await safeUpdateProgress(job, 20, 'session-created');
    
    // Step 2: Get conversation context
    const { conversationContext, conversationHistory } = await getConversationContext(sessionId, session);
    
    await safeUpdateProgress(job, 25, 'context-loaded');
    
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
    
    await safeUpdateProgress(job, 30, 'query-validated');
    
    // Step 3: Query Analysis (Layer 1)
    const { routingDecision, querySpec } = await analyzeQuery(
      message,
      sessionId,
      conversationContext,
      conversationHistory
    );
    
    await safeUpdateProgress(job, 40, 'query-analyzed');
    
    logger.debug('QuerySpec generated:', {
      intent: querySpec.intent,
      confidence: querySpec.confidence,
      routingDecision: querySpec.routing_decision
    });
    
    // Step 4: Route to appropriate handler
    let response: any;
    let usedRAG = false;
    let retrievedDocIds: string[] = [];
    
    await safeUpdateProgress(job, 50, 'routing-complete');
    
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
      
      // Production-grade heartbeat progress updates during RAG response
      // Prevents progress bar from appearing stuck during Gemini retries
      const ragStartTime = Date.now();
      const HEARTBEAT_INTERVAL_MS = 12000; // Update every 12 seconds
      const INITIAL_PROGRESS = 50;
      const TARGET_PROGRESS = 70;
      const MAX_DURATION_MS = 10 * 60 * 1000; // Maximum 10 minutes (safety limit)
      const INITIAL_DELAY_MS = 15000; // Start updates after 15 seconds
      
      let heartbeatInterval: NodeJS.Timeout | null = null;
      let heartbeatCount = 0;
      let isCleanedUp = false;
      let lastProgressUpdate = INITIAL_PROGRESS;
      let consecutiveFailures = 0;
      const MAX_CONSECUTIVE_FAILURES = 3; // Stop heartbeat if Redis fails 3 times
      
      // Cleanup function to prevent memory leaks
      const cleanupHeartbeat = () => {
        if (!isCleanedUp && heartbeatInterval) {
          clearInterval(heartbeatInterval);
          heartbeatInterval = null;
          isCleanedUp = true;
          
          const ragDuration = Date.now() - ragStartTime;
          if (ragDuration > 30000) {
            logger.info(`⏱️ RAG response took ${Math.round(ragDuration / 1000)}s (${heartbeatCount} heartbeat updates sent)`);
          }
        }
      };
      
      // Start heartbeat updates after initial delay
      heartbeatInterval = setInterval(async () => {
        // Safety check: Stop if maximum duration exceeded
        const elapsed = Date.now() - ragStartTime;
        if (elapsed > MAX_DURATION_MS) {
          logger.warn(`⚠️ RAG heartbeat exceeded max duration (${MAX_DURATION_MS}ms), stopping updates`);
          cleanupHeartbeat();
          return;
        }
        
        // Only start updating after initial delay
        if (elapsed < INITIAL_DELAY_MS) {
          return;
        }
        
        heartbeatCount++;
        
        // Gradually increase progress from 50% to 70% over time
        // Formula: 50 + (20 * min(1, (elapsed - INITIAL_DELAY) / 120000))
        // Reaches 70% after ~2 minutes, but continues updating to show activity
        const progressIncrement = Math.min(20, Math.floor((elapsed - INITIAL_DELAY_MS) / 6000)); // 1% every 6 seconds
        const currentProgress = Math.min(
          TARGET_PROGRESS, 
          INITIAL_PROGRESS + Math.max(0, progressIncrement)
        );
        
        // Only update if progress actually changed (avoid unnecessary Redis calls)
        if (currentProgress !== lastProgressUpdate) {
          try {
            // Check if job is still active (prevent updates on cancelled/failed jobs)
            const jobState = await job.getState();
            if (jobState !== 'active') {
              logger.debug(`💓 Job no longer active (${jobState}), stopping heartbeat`);
              cleanupHeartbeat();
              return;
            }
            
            // Wrap updateProgress with OOM error handling
            try {
              await job.updateProgress(currentProgress);
              lastProgressUpdate = currentProgress;
              consecutiveFailures = 0; // Reset failure counter on success
            } catch (updateError: any) {
              const errorMessage = updateError?.message || String(updateError) || '';
              const isOOMErrorPattern = errorMessage.includes('OOM') || 
                                        errorMessage.includes('bigredis-max-ram') ||
                                        errorMessage.includes('command not allowed when used RAM');
              
              if (isOOMErrorPattern) {
                // Verify actual memory usage before logging OOM error
                try {
                  const { getRedisMemoryInfo } = await import('../services/redisMemoryMonitor');
                  const memoryInfo = await getRedisMemoryInfo();
                  
                  // Only log OOM error if memory usage is actually high (>= 85%)
                  if (memoryInfo && memoryInfo.usagePercentRss >= 85) {
                    logger.error('❌ Redis OOM during heartbeat progress update (memory usage high):', {
                      error: errorMessage,
                      currentProgress,
                      elapsed: Math.round(elapsed / 1000),
                      usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`
                    });
                    // Stop heartbeat on confirmed OOM (can't update progress anyway)
                    cleanupHeartbeat();
                    return;
                  } else {
                    // Memory is fine, likely a false positive - log at debug level
                    logger.debug('Heartbeat progress update failed with OOM-like error, but memory usage is normal (likely false positive):', {
                      error: errorMessage,
                      currentProgress,
                      elapsed: Math.round(elapsed / 1000)
                    });
                    // Continue heartbeat - don't stop on false positives
                    return;
                  }
                } catch (memoryCheckError) {
                  // Can't verify memory, log at debug level and continue
                  logger.debug('Heartbeat progress update failed with OOM-like error (could not verify memory):', {
                    error: errorMessage,
                    currentProgress,
                    elapsed: Math.round(elapsed / 1000)
                  });
                  // Continue heartbeat - don't stop if we can't verify
                  return;
                }
              }
              // Re-throw non-OOM errors
              throw updateError;
            }
            
            logger.debug(`💓 RAG heartbeat: ${currentProgress}% (elapsed: ${Math.round(elapsed / 1000)}s)`);
          } catch (error: any) {
            consecutiveFailures++;
            logger.warn(`⚠️ Heartbeat progress update failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`, {
              error: error?.message || String(error),
              currentProgress,
              elapsed: Math.round(elapsed / 1000)
            });
            
            // Stop heartbeat if too many consecutive failures (likely Redis issue)
            if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
              logger.error('❌ Too many heartbeat failures, stopping updates to prevent spam');
              cleanupHeartbeat();
            }
          }
        }
      }, HEARTBEAT_INTERVAL_MS);
      
      try {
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
      } catch (error) {
        // Re-throw error but ensure cleanup happens
        throw error;
      } finally {
        // Always cleanup heartbeat interval (prevents memory leaks)
        cleanupHeartbeat();
      }
    }
    
    await safeUpdateProgress(job, 70, 'rag-complete');
    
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
    
    await safeUpdateProgress(job, 80, 'history-updated');
    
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
    
    await safeUpdateProgress(job, 90, 'query-logged');
    
    // Step 7: Save messages to database
    await saveMessages(
      session,
      message,
      response,
      userId,
      searchOptions
    );
    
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
    
    // Try to update progress to 100%, but don't let failure prevent completion
    try {
      await safeUpdateProgress(job, 100, 'complete');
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
    fetch('http://127.0.0.1:7242/ingest/f9b8c661-8485-4ce1-8916-373fc7c339db',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'chatQueueWorker.ts:921',message:'Creating standard worker with connection options',data:{commandTimeout:connection?.commandTimeout,connectTimeout:connection?.connectTimeout,lazyConnect:connection?.lazyConnect,enableOfflineQueue:connection?.enableOfflineQueue,maxRetriesPerRequest:connection?.maxRetriesPerRequest,hasConnection:!!connection},timestamp:Date.now(),sessionId:'debug-session',runId:'run1',hypothesisId:'A'})}).catch(()=>{});
    // #endregion
    
    standardWorker = new Worker<ChatJobData, ChatJobResult>(
      'chat-processing',
      processChatJob,
      workerOptions as any
    );
    
    // #region agent log
    const workerConnection = (standardWorker as any).connection;
    fetch('http://127.0.0.1:7242/ingest/f9b8c661-8485-4ce1-8916-373fc7c339db',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'chatQueueWorker.ts:928',message:'Standard worker created - checking actual connection options',data:{hasConnection:!!workerConnection,connectionStatus:workerConnection?.status,optionsCommandTimeout:workerConnection?.options?.commandTimeout,optionsConnectTimeout:workerConnection?.options?.connectTimeout,optionsLazyConnect:workerConnection?.options?.lazyConnect,optionsEnableOfflineQueue:workerConnection?.options?.enableOfflineQueue,optionsMaxRetriesPerRequest:workerConnection?.options?.maxRetriesPerRequest,isReady:workerConnection?.status==='ready'},timestamp:Date.now(),sessionId:'debug-session',runId:'run1',hypothesisId:'B'})}).catch(()=>{});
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
  
  // Add connection monitoring for both workers
  // Note: Connection errors are expected during reconnection and are handled automatically
  if (standardWorker) {
    // Monitor Redis connection state
    const standardConnection = (standardWorker as any).connection;
    if (standardConnection) {
      let lastErrorTime: Date | null = null;
      const ERROR_THROTTLE_MS = 60000; // Only log errors once per minute
      
      standardConnection.on('error', (err: any) => {
        const errorMessage = err?.message || String(err) || 'Unknown error';
        const isTimeoutError = errorMessage.includes('timeout') || 
                              errorMessage.includes('Command timed out');
        
        // Throttle error logging to prevent spam
        const now = new Date();
        const shouldLog = !lastErrorTime || 
                         (now.getTime() - lastErrorTime.getTime()) >= ERROR_THROTTLE_MS;
        
        if (shouldLog) {
          if (isTimeoutError) {
            // Timeout errors are expected with slow networks - log at debug level
            logger.debug('⚠️ Standard worker Redis connection timeout (will retry):', {
              error: errorMessage,
              note: 'This is normal with slow network connections. Connection will retry automatically.'
            });
          } else {
            logger.warn('⚠️ Standard worker Redis connection error:', {
              error: errorMessage
            });
          }
          lastErrorTime = now;
        }
      });
    }
  }
  
  if (priorityWorker) {
    // Monitor Redis connection state
    const priorityConnection = (priorityWorker as any).connection;
    if (priorityConnection) {
      let lastErrorTime: Date | null = null;
      const ERROR_THROTTLE_MS = 60000; // Only log errors once per minute
      
      priorityConnection.on('error', (err: any) => {
        const errorMessage = err?.message || String(err) || 'Unknown error';
        const isTimeoutError = errorMessage.includes('timeout') || 
                              errorMessage.includes('Command timed out');
        
        // Throttle error logging to prevent spam
        const now = new Date();
        const shouldLog = !lastErrorTime || 
                         (now.getTime() - lastErrorTime.getTime()) >= ERROR_THROTTLE_MS;
        
        if (shouldLog) {
          if (isTimeoutError) {
            // Timeout errors are expected with slow networks - log at debug level
            logger.debug('⚠️ Priority worker Redis connection timeout (will retry):', {
              error: errorMessage,
              note: 'This is normal with slow network connections. Connection will retry automatically.'
            });
          } else {
            logger.warn('⚠️ Priority worker Redis connection error:', {
              error: errorMessage
            });
          }
          lastErrorTime = now;
        }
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

