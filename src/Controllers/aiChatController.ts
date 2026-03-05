/**
 * AI Chat Controller
 * 
 * Clean architecture implementation with separation of concerns
 * All business logic moved to helpers
 */

import { Request, Response } from 'express';
import { analyzeQuery } from './helpers/queryAnalysisHelper';
import {
  handleWebSearch,
  handleMemoryResponse,
  handleRAGResponse,
  getOrCreateSession,
  getConversationContext,
  saveMessages
} from './helpers/aiChatControllerHelper';
import { addToQueryHistory } from '../services/memoryService';
import { logQueryTransformation } from '../services/queryTransformationService';
import logger from '../utils/logger';
import { hydrateMemoryToRedis } from '../services/redisMemoryService';
import { enqueueChatMessage } from '../services/queueService';
import aiService from '../services/aiService';
import { createAndProcessQuery } from '../services/queryProcessorService';
import { getJobStatus, getQueueHealth } from '../services/queueService';
import { AppDataSource } from '../Database/config/database';
import { QueryProcessingState } from '../Database/models/QueryProcessingState';
import { validateAndFixIndexMapping } from '../services/searchService';
import { ChainOfThoughtProgress, isStructuredProgress, ProgressStep } from '../types/progressTypes';
import { getChunksIndexForRole } from '../utils/roleBasedConfig';

const processingRepo = AppDataSource.getRepository(QueryProcessingState);
// Extend Request type to include user
interface AuthenticatedRequest extends Request {
  user?: {
    id?: string;
    tenantId?: string;
    userId?: string;
  };
}

/**
 * Send chat message with RAG
 * Main entry point for chat queries
 * Now uses queue-based architecture for async processing
 */
export const sendMessage = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    logger.info('AI Chat API Request received:', {
      method: req.method,
      url: req.url,
      body: req.body,
      user: req.user,
      timestamp: new Date().toISOString()
    });

    const { message, searchOptions = {}, sessionId, searchMode = 'all', priority = false } = req.body;

    if (!message) {
      logger.warn('Missing message in request');
      return res.status(400).json({
        success: false,
        message: 'Message is required'
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    // Step 1: Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found or could not be created' });
    }

    // Step 1.5: Hydrate memory from DB to Redis if session exists
    if (sessionId) {
      try {
        await hydrateMemoryToRedis(sessionId);
      } catch (error) {
        logger.warn('Failed to hydrate memory to Redis:', error);
        // Continue anyway, not critical
      }
    }

    // Step 2: Get conversation context
    const { conversationHistory } = await getConversationContext(sessionId, session);

    // Step 3: Calculate reliable message index
    // Use session.messageCount (atomic, accurate) instead of conversationHistory.length
    // Each exchange = 2 messages (user + assistant), so next message index = (count / 2) + 1
    // Add timestamp component to ensure uniqueness and prevent race conditions
    const baseMessageIndex = Math.floor((session.messageCount || 0) / 2) + 1;
    const timestamp = Date.now();
    const messageIndex = `${baseMessageIndex}-${timestamp}`;

    // Step 4: Enqueue the chat message for processing
    const userRole = (req as any).user?.role;
    const chunksIndex = getChunksIndexForRole(userRole);

    const job = await enqueueChatMessage({
      sessionId: session.id,
      messageIndex,
      message,
      userId,
      tenantId: req.user?.tenantId,
      searchOptions: { ...searchOptions, chunksIndex },
      searchMode,
      conversationHistory,
      userRole
    }, priority);

    logger.info('📥 Chat message enqueued:', {
      jobId: job.id,
      sessionId: session.id,
      messageIndex,
      baseIndex: baseMessageIndex,
      sessionMessageCount: session.messageCount
    });

    // Return job ID immediately for polling
    return res.json({
      success: true,
      message: 'Chat message queued for processing',
      data: {
        jobId: job.id,
        sessionId: session.id,
        status: 'queued',
        estimatedWaitTime: 'processing...'
      }
    });

  } catch (error: any) {
    logger.error('AI chat error:', error);
    return res.status(500).json({
      success: false,
      message: 'Chat failed',
      error: error?.message
    });
  }
};

/**
 * Stream chat message with RAG
 * Handles streaming responses for real-time chat
 */
export const streamMessage = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
  try {
    const { message, searchOptions = {} } = req.body;

    if (!message) {
      return res.status(400).json({
        success: false,
        message: 'Message is required'
      });
    }

    // Set up streaming response
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Get user role for index selection
    const userRole = (req as any).user?.role;
    const chunksIndex = getChunksIndexForRole(userRole);

    // Use RAG with search for context
    const stream = await aiService.streamWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: searchOptions.maxResults || 5,
      minScore: searchOptions.minScore || 0.7,
      searchType: searchOptions.searchType || 'hybrid',
      chunksIndex,
      ...searchOptions
    });

    // Pipe the stream to the response
    stream.on('data', (chunk) => {
      res.write(chunk);
    });

    stream.on('end', () => {
      res.end();
    });

    stream.on('error', (error) => {
      logger.error('Stream error:', error);
      res.status(500).end('Stream error');
    });

  } catch (error: any) {
    logger.error('AI chat stream error:', error);
    return res.status(500).json({
      success: false,
      message: 'Chat stream failed',
      error: error?.message
    });
  }
};

/**
 * Send async chat message - returns processing ID immediately
 * Handles async processing for long-running queries
 */
export const sendAsyncMessage = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    logger.info('Async AI Chat API Request received:', {
      method: req.method,
      url: req.url,
      body: req.body,
      user: req.user,
      timestamp: new Date().toISOString()
    });

    const { message, searchOptions = {}, sessionId, searchMode = 'all' } = req.body;

    if (!message) {
      return res.status(400).json({
        success: false,
        message: 'Message is required'
      });
    }

    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    // Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found or could not be created' });
    }

    // Retrieve conversation context
    const { conversationContext } = await getConversationContext(sessionId, session);

    // Determine docId filter
    let docIdFilter: string | undefined;
    if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
      docIdFilter = session.attachedDocuments[0].docId;
    }

    // Get user role for index selection
    const userRole = (req as any).user?.role;
    const chunksIndex = getChunksIndexForRole(userRole);

    const processing = await createAndProcessQuery(
      userId,
      message,
      conversationContext,
      {
        ...searchOptions,
        tenantId: req.user?.tenantId,
        docId: docIdFilter,
        minScore: searchOptions.minScore ?? 0.7,
        searchType: searchMode === 'document' ? 'text' : (searchOptions.searchType || 'hybrid'),
        chunksIndex
      },
      session.id
    );

    return res.json({
      success: true,
      message: 'Query processing started',
      data: {
        processingId: processing.id,
        status: processing.status,
        sessionId: session.id,
        createdAt: processing.createdAt,
      }
    });
  } catch (error: any) {
    logger.error('Async chat error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to start async processing',
      error: error?.message
    });
  }
};

/**
 * Simple chat without RAG (for testing)
 */
export const simpleChat = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { message } = req.body;

    if (!message) {
      return res.status(400).json({
        success: false,
        message: 'Message is required'
      });
    }

    const response = await aiService.chat([
      { role: 'user', content: message }
    ]);

    return res.json({
      success: true,
      data: {
        response: response.text,
        model: response.model,
        usage: response.usage
      }
    });
  } catch (error: any) {
    logger.error('Simple AI chat error:', error);
    return res.status(500).json({
      success: false,
      message: 'Simple chat failed',
      error: error?.message
    });
  }
};

/**
 * Test AI service directly (debug endpoint)
 */
export const testAiService = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { message = "Chung" } = req.body;

    logger.debug('Testing AI service directly with message:', message);

    // Get user role for index selection
    const userRole = (req as any).user?.role;
    const chunksIndex = getChunksIndexForRole(userRole);

    const response = await aiService.chatWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: 3,
      minScore: 0.7,
      searchType: 'hybrid',
      chunksIndex
    });

    return res.json({
      success: true,
      data: {
        response: response.text,
        sources: response.sources,
        sourcesCount: response.sources?.length || 0
      }
    });
  } catch (error: any) {
    logger.error('Test AI service error:', error);
    return res.status(500).json({
      success: false,
      message: 'Test AI service failed',
      error: error?.message
    });
  }
};

/**
 * Get processing status and result
 * Supports both queue-based jobs and legacy QueryProcessingState
 */
export const getProcessingStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    // CRITICAL: Disable caching for status endpoint to prevent 304 responses
    // Status can change even if ETag matches (e.g., job completes but state update fails)
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    // Disable ETag to prevent 304 responses
    res.removeHeader('ETag');

    const { processingId } = req.params;
    const userId = req.user?.userId || req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    // Try queue-based job first
    const jobStatus = await getJobStatus(processingId);

    if (jobStatus) {
      // Queue-based job
      // Log progress format for debugging
      if (isStructuredProgress(jobStatus.progress)) {
        logger.debug('📤 Sending structured progress to frontend:', {
          jobId: processingId,
          percentage: jobStatus.progress.percentage,
          step: jobStatus.progress.step,
          message: jobStatus.progress.message,
          hasMetadata: !!jobStatus.progress.metadata,
          hasMasterAnalysis: !!jobStatus.progress.metadata?.masterAnalysis
        });
      }

      const response: any = {
        success: true,
        data: {
          id: jobStatus.id,
          status: jobStatus.state,
          progress: jobStatus.progress, // This now supports both number and ChainOfThoughtProgress
          createdAt: jobStatus.createdAt,
          processedAt: jobStatus.processedAt,
          finishedAt: jobStatus.finishedAt,
          delayed: jobStatus.delayed,
          stalled: jobStatus.stalled,
          waitTime: jobStatus.waitTime,
          estimatedCompletion: jobStatus.estimatedCompletion
        }
      };

      // If job is stalled or delayed, check queue health
      if (jobStatus.stalled || (jobStatus.delayed && jobStatus.waitTime && jobStatus.waitTime > 60000)) {
        try {
          const health = await getQueueHealth();
          if (!health.healthy || health.issues.length > 0) {
            response.data.healthWarning = {
              message: 'Queue or worker health issues detected',
              issues: health.issues,
              hasWorkers: health.queues.standard.hasWorkers || health.queues.priority.hasWorkers
            };
          }
        } catch (error) {
          logger.warn('Failed to get queue health for status check:', error);
        }
      }

      // CRITICAL FIX: Check for result even if state is "active" (handles Redis OOM cases)
      if (jobStatus.result && (jobStatus.state === 'completed' || jobStatus.result.success)) {
        // Job has a result - treat as completed even if state says "active"
        response.data.status = 'completed'; // Force status to completed
        // Preserve structured progress format if it exists, otherwise create structured progress with 100%
        if (isStructuredProgress(jobStatus.progress)) {
          response.data.progress = {
            ...jobStatus.progress,
            percentage: 100,
            step: ProgressStep.COMPLETE,
            message: 'Response ready!',
            details: 'Processing complete'
          } as ChainOfThoughtProgress;
        } else {
          // If it was a number, create structured progress for consistency
          response.data.progress = {
            percentage: 100,
            step: ProgressStep.COMPLETE,
            message: 'Response ready!',
            details: 'Processing complete'
          } as ChainOfThoughtProgress;
        }
        response.data.result = jobStatus.result;
        if (jobStatus.result.success && jobStatus.result.response) {
          response.data.response = jobStatus.result.response.text;
          response.data.model = jobStatus.result.response.model;
          response.data.usage = jobStatus.result.response.usage;
          response.data.sources = jobStatus.result.response.sources;
          response.data.groupedSources = jobStatus.result.response.groupedSources;
          response.data.documentMatches = jobStatus.result.response.documentMatches;
          response.data.llmContextChunkIds = jobStatus.result.response.llmContextChunkIds;
          response.data.routingDecision = jobStatus.result.routingDecision;
        }
      } else if (jobStatus.state === 'failed' && jobStatus.error) {
        response.data.error = jobStatus.error;
      } else if (jobStatus.state === 'waiting' || jobStatus.state === 'delayed') {
        // Provide helpful message for waiting jobs
        response.data.message = jobStatus.stalled
          ? 'Job appears to be stalled. Workers may not be processing jobs.'
          : 'Job is queued and waiting for processing.';
      } else if (jobStatus.state === 'active' && jobStatus.stalled) {
        // Active but stalled - provide helpful message
        response.data.message = 'Job is processing but appears to be taking longer than expected. Please wait...';
      }

      return res.json(response);
    }

    // If job not found, check if it's a worker/queue issue
    try {
      const health = await getQueueHealth();
      if (!health.healthy || !health.queues.standard.hasWorkers) {
        return res.status(503).json({
          success: false,
          message: 'Job not found. Queue or worker health issues detected.',
          data: {
            health: {
              healthy: health.healthy,
              issues: health.issues,
              hasWorkers: health.queues.standard.hasWorkers || health.queues.priority.hasWorkers
            }
          }
        });
      }
    } catch (error) {
      logger.warn('Failed to check queue health:', error);
    }

    // Fallback to legacy QueryProcessingState
    // IMPORTANT: BullMQ job IDs have the format "{uuid}-{messageIndex}-{timestamp}"
    // which is NOT a valid PostgreSQL UUID. Before querying the DB (which has a UUID
    // column), we must validate the ID is a proper UUID. If it's a BullMQ job ID,
    // the job simply expired from Redis and the client should treat it as not found.
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_REGEX.test(processingId)) {
      // This is a BullMQ job ID that has expired from Redis — not a legacy DB record
      logger.warn('Job not found (likely expired from Redis):', {
        processingId,
        note: 'BullMQ job ID is not a valid UUID — skipping legacy DB lookup'
      });
      return res.status(404).json({
        success: false,
        message: 'Job not found. It may have expired from the queue.',
        data: { processingId }
      });
    }

    const processing = await processingRepo.findOne({
      where: {
        id: processingId,
        user: { id: userId }
      },
      relations: ['session'],
    });

    if (!processing) {
      return res.status(404).json({
        success: false,
        message: 'Processing state not found'
      });
    }

    return res.json({
      success: true,
      data: {
        id: processing.id,
        status: processing.status,
        currentStep: processing.currentStepMessage,
        progressPercentage: processing.progressPercentage,
        rawQuery: processing.rawQuery,
        querySpec: processing.querySpec,
        response: processing.response,
        errorMessage: processing.errorMessage,
        metadata: processing.metadata,
        createdAt: processing.createdAt,
        startedAt: processing.startedAt,
        completedAt: processing.completedAt,
        sessionId: processing.session?.id,
      }
    });
  } catch (error: any) {
    logger.error('Get processing status error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get processing status',
      error: error?.message
    });
  }
};

/**
 * Admin endpoint to validate and fix index mapping
 */
export const fixIndexMapping = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    logger.info('Admin request to validate and fix index mapping...');
    await validateAndFixIndexMapping();

    return res.json({
      success: true,
      message: 'Index mapping validation completed. Check logs for details.'
    });
  } catch (error: any) {
    logger.error('Failed to fix index mapping:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fix index mapping',
      error: error?.message
    });
  }
};
