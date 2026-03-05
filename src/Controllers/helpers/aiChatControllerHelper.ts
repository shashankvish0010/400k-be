import { Request } from 'express';
import { ChatSession } from '../../Database/models/ChatSession';
import { ChatMessage } from '../../Database/models/ChatMessage';
import { AppDataSource } from '../../Database/config/database';
import { RoutingDecision } from '../../types/ragTypes';
import { QuerySpec, ConversationContext } from '../../types/queryTransformation';
import { ChatResponse } from '../../services/aiService';
import { ProgressCallback, ProgressStep } from '../../types/progressTypes';
import {
  getRelevantMemory,
  addDocumentToMemory,
  getDocumentsFromMemory
} from '../../services/memoryService';
import { sanitizeSourceText } from '../../utils/sourceUtils';
import { trackError } from '../../services/monitoringService';
import { getDefaultModel } from '../../utils/modelUtils';
import { executeWithDbRetry } from '../../utils/dbConnectionHelper';
import logger from '../../utils/logger';
import aiService from '../../services/aiService';
import { planTask } from '../../services/taskPlanningService';
import { querySpecStateManager } from '../../services/querySpecStateManager';
import { retrieveRAGContext } from '../../services/retrievalService';
import { generateResponse } from '../../services/responseGenerationService';
import { extractStructuredData } from '../../services/extractionService';
import { aggregateData } from '../../services/aggregationService';
import { searchChunksHybrid } from '../../services/searchService';

const messageRepo = AppDataSource.getRepository(ChatMessage);
const sessionRepo = AppDataSource.getRepository(ChatSession);

// Extend Request type to include user
interface AuthenticatedRequest extends Request {
  user?: {
    id?: string;
    tenantId?: string;
    userId?: string;
  };
}

/**
 * Determine if document context from OpenSearch is needed for memory-based responses
 */
async function shouldUseDocumentContext(
  query: string,
  memoryDocuments: Array<{ docId: string; docName: string; summary: string; keyFacts: string[] }>,
  filterInstructions?: string
): Promise<boolean> {
  if (filterInstructions) {
    logger.info('📚 Filter instructions detected - document context needed');
    return true;
  }

  const filterKeywords = [
    'filter', 'sort', 'analyze', 'compare', 'summarize', 'extract',
    'find', 'show', 'list', 'which', 'what are', 'details', 'specific',
    'from these', 'from those', 'in these', 'in those', 'among these'
  ];

  const queryLower = query.toLowerCase();
  const hasFilterKeyword = filterKeywords.some(keyword => queryLower.includes(keyword));

  if (hasFilterKeyword) {
    logger.info('📚 Filter/analysis keyword detected - document context needed');
    return true;
  }

  const detailKeywords = ['page', 'section', 'clause', 'paragraph', 'quote', 'exact', 'precise'];
  const hasDetailKeyword = detailKeywords.some(keyword => queryLower.includes(keyword));

  if (hasDetailKeyword) {
    logger.info('📚 Detail keyword detected - document context needed');
    return true;
  }

  logger.info('📚 Using document context by default for memory responses');
  return true;
}

/**
 * Extract key facts from text
 */
function extractKeyFacts(text: string): string[] {
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 20);
  const keyFacts: string[] = [];

  const legalKeywords = ['court', 'order', 'judgment', 'case', 'party', 'plaintiff', 'defendant', 'contract', 'agreement', 'clause'];

  for (const sentence of sentences.slice(0, 5)) {
    const lowerSentence = sentence.toLowerCase();
    if (legalKeywords.some(keyword => lowerSentence.includes(keyword))) {
      keyFacts.push(sentence.trim().substring(0, 200));
      if (keyFacts.length >= 5) break;
    }
  }

  if (keyFacts.length === 0 && sentences.length > 0) {
    keyFacts.push(...sentences.slice(0, 3).map(s => s.trim().substring(0, 200)));
  }

  return keyFacts;
}

/**
 * Handle web search requests
 */
export async function handleWebSearch(
  message: string,
  sessionId: string | undefined,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>,
  user: AuthenticatedRequest['user'],
  searchOptions: any
): Promise<ChatResponse> {
  logger.info('Using web search with memory context');

  const response = await aiService.simpleChat(message, {
    tenantId: user?.tenantId,
    model: searchOptions.model || getDefaultModel(), // Use AI_TYPE-based model, not hardcoded
    ...searchOptions
  });

  return response;
}

/**
 * Handle memory-based responses
 */
export async function handleMemoryResponse(
  message: string,
  sessionId: string | undefined,
  routingDecision: RoutingDecision,
  querySpec: QuerySpec,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>,
  user: AuthenticatedRequest['user'],
  bucket?: string
): Promise<ChatResponse> {
  logger.info('Answering from memory');
  const memoryContext = sessionId ? await getRelevantMemory(sessionId, message) : null;

  if (memoryContext && memoryContext.documents.length > 0) {
    const memoryDocs = routingDecision.memoryReferences && routingDecision.memoryReferences.length > 0 && sessionId
      ? await getDocumentsFromMemory(sessionId, routingDecision.memoryReferences)
      : memoryContext.documents;

    const needsDocumentContext = await shouldUseDocumentContext(
      message,
      memoryDocs,
      routingDecision.filterInstructions
    );

    let ragContext: any = null;
    let searchResults: any[] = [];

    if (needsDocumentContext) {
      logger.info('📚 Document context needed - searching OpenSearch with memory document IDs');

      const docIds = memoryDocs.map(doc => doc.docId);

      try {
        const queryVector = await aiService.embed(message);
        const vector = Array.isArray(queryVector) ? queryVector[0].vector : queryVector.vector;

        searchResults = await searchChunksHybrid(
          vector,
          message,
          {
            size: 20,
            tenantId: user?.tenantId,
            querySpec: {
              ...querySpec,
              doc_refs: docIds
            }
          }
        );

        logger.info(`✅ Found ${searchResults.length} relevant chunks from memory documents`);

        if (searchResults.length > 0) {
          ragContext = {
            chunks: searchResults,
            documents: memoryDocs
          };
        }
      } catch (searchError) {
        logger.warn('⚠️ Failed to search OpenSearch for document context:', searchError);
      }
    }

    const docNamesList = memoryDocs.map(doc => doc.docName).join(', ');
    let memoryContextText = `## Available Documents in Memory:\n${docNamesList}\n\n## Document Details:\n${memoryDocs.map(doc =>
      `Document: ${doc.docName} (${doc.docId})\nSummary: ${doc.summary}\nKey Facts: ${doc.keyFacts.join(', ')}`
    ).join('\n\n')}`;

    if (memoryContext.queryHistory && memoryContext.queryHistory.length > 0) {
      const recentHistory = memoryContext.queryHistory.slice(-5);
      const historyText = recentHistory.map((q, idx) => {
        const isMostRecent = idx === recentHistory.length - 1;
        let text = `${isMostRecent ? '**MOST RECENT QUERY:**\n' : ''}Q: ${q.query}\nA: ${q.response.substring(0, 200)}${q.response.length > 200 ? '...' : ''}`;

        if (q.documentsUsed && q.documentsUsed.length > 0) {
          const docNames = q.documentsUsed.map(d => d.docName).join(', ');
          text += `\n**📄 Documents used in this response: ${docNames}**`;
        } else if (q.sources && q.sources.length > 0) {
          const docNames = [...new Set(q.sources.map(s => s.original_file_name))].join(', ');
          text += `\n**📄 Documents used in this response: ${docNames}**`;
        } else if (q.documentIds && q.documentIds.length > 0) {
          const docNames = q.documentIds.map(id => {
            const doc = memoryDocs.find(d => d.docId === id);
            return doc ? doc.docName : id;
          }).join(', ');
          text += `\n**📄 Documents used in this response: ${docNames}**`;
        }
        return text;
      }).join('\n\n---\n\n');

      memoryContextText = `${memoryContextText}\n\n## Recent Query History (with document sources):\n${historyText}`;
    }

    if (ragContext && ragContext.chunks.length > 0) {
      const ragText = ragContext.chunks.map((chunk: any) =>
        `[Document: ${chunk.original_file_name || chunk.doc_id}, Page ${chunk.page_number || 'N/A'}]\n${chunk.text?.substring(0, 500) || ''}`
      ).join('\n\n---\n\n');

      memoryContextText = `${memoryContextText}\n\n## Detailed Document Content:\n${ragText}`;
    }

    const response = await aiService.chatWithMemory(
      message,
      memoryContextText,
      conversationHistory,
      {
        tenantId: user?.tenantId,
        querySpec: {
          ...querySpec,
          doc_refs: memoryDocs.map(doc => doc.docId)
        },
        filterInstructions: routingDecision.filterInstructions,
        memoryDocuments: memoryDocs,
        ragContext: ragContext,
        bucket
      }
    );

    // ✅ FIX: Check if response indicates insufficient information and fallback to RAG
    const insufficientInfoIndicators = [
      "don't have enough",
      "don't have access to",
      "cannot find",
      "not found in",
      "no information",
      "no context",
      "not available",
      "unable to find",
      "could not find",
      "does not contain",
      "not in the memory",
      "not in memory",
      "memory doesn't contain",
      "memory does not contain"
    ];

    const responseLower = response.text.toLowerCase();
    const indicatesInsufficient = insufficientInfoIndicators.some(indicator =>
      responseLower.includes(indicator)
    );

    // Also check if response is very short (likely indicates insufficient info)
    const isTooBrief = response.text.trim().length < 100 && (
      responseLower.includes("i ") ||
      responseLower.includes("the ") ||
      responseLower.includes("based on")
    );

    if (indicatesInsufficient || (isTooBrief && !ragContext)) {
      logger.warn('⚠️ Memory response indicates insufficient information, falling back to RAG:', {
        indicatesInsufficient,
        isTooBrief,
        responseLength: response.text.length,
        responsePreview: response.text.substring(0, 150)
      });

      // Fallback to RAG - need to get session for handleRAGResponse
      if (sessionId) {
        try {
          const sessionRepository = AppDataSource.getRepository(ChatSession);
          const session = await sessionRepository.findOne({
            where: { id: sessionId }
          });

          if (session) {
            logger.info('🔄 Falling back to RAG for insufficient memory response');
            // Update routing decision to force RAG
            const fallbackRoutingDecision: RoutingDecision = {
              ...routingDecision,
              useMemory: false,
              needsExternalRAG: true,
              reasoning: 'Memory response insufficient, falling back to RAG'
            };

            // Call handleRAGResponse directly (it's in the same file, exported)
            return await handleRAGResponse(
              message,
              querySpec,
              fallbackRoutingDecision,
              session,
              conversationHistory,
              user,
              {}, // searchOptions
              'all' // searchMode
            );
          }
        } catch (fallbackError) {
          logger.error('❌ Failed to fallback to RAG:', fallbackError);
          // Return original response if fallback fails
        }
      }
    }

    return response;
  } else {
    // ✅ FIX: When memory is empty, fallback to RAG instead of returning failure message
    logger.info('⚠️ Memory is empty or has no documents, falling back to RAG');

    if (sessionId) {
      try {
        const sessionRepository = AppDataSource.getRepository(ChatSession);
        const session = await sessionRepository.findOne({
          where: { id: sessionId }
        });

        if (session) {
          logger.info('🔄 Falling back to RAG - memory is empty');
          // Update routing decision to force RAG
          const fallbackRoutingDecision: RoutingDecision = {
            ...routingDecision,
            useMemory: false,
            needsExternalRAG: true,
            reasoning: 'Memory is empty, falling back to RAG'
          };

          // Call handleRAGResponse directly (it's in the same file, exported)
          return await handleRAGResponse(
            message,
            querySpec,
            fallbackRoutingDecision,
            session,
            conversationHistory,
            user,
            {}, // searchOptions
            'all' // searchMode
          );
        }
      } catch (fallbackError) {
        logger.error('❌ Failed to fallback to RAG when memory is empty:', fallbackError);
      }
    }

    // If fallback fails, return the original failure message
    return {
      text: "I don't have enough context from our previous conversation to answer this question. Could you provide more details or ask me to search for new documents?",
      model: 'none',
      sources: [],
      documentMatches: [],
      llmContextChunkIds: []
    };
  }
}

/**
 * Handle RAG-based responses
 * Uses Layer 2 (Retrieval) and Layer 3 (Response Generation)
 */
export async function handleRAGResponse(
  message: string,
  querySpec: QuerySpec,
  routingDecision: RoutingDecision,
  session: ChatSession,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>,
  user: AuthenticatedRequest['user'],
  searchOptions: any,
  searchMode: string = 'all',
  updateProgress?: ProgressCallback
): Promise<ChatResponse> {
  logger.info('Performing RAG with clean architecture');

  // Determine document filter
  const { docIdFilter, updatedQuerySpec } = determineDocumentFilter(
    querySpec,
    searchMode,
    session
  );

  const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);

  // Step 1: Task Planning
  if (updateProgress) {
    await updateProgress({
      percentage: 30,
      step: ProgressStep.ANALYZING,
      message: 'Planning retrieval strategy...',
      details: 'Analyzing query and determining search approach'
    });
  }

  const taskPlan = await planTask(message, querySpec, {
    recentMessages: conversationHistory.map(m => ({
      type: m.type,
      content: m.content
    })),
    attachedDocuments: session.attachedDocuments || [],
    activeDocuments: session.attachedDocuments || []
  });

  logger.info('📋 Task plan created:', {
    taskType: taskPlan.taskType,
    retrievalStrategy: taskPlan.retrievalStrategy,
    subTasks: taskPlan.subTasks.length,
    complexity: taskPlan.estimatedComplexity,
    requiresAggregation: taskPlan.requiresAggregation
  });

  // Store active state for future filter refinements
  if (session.id && taskPlan.taskType !== 'FILTER_REFINEMENT' && taskPlan.taskType !== 'SORT_REFINEMENT') {
    querySpecStateManager.setActiveState(session.id, querySpec, taskPlan);
  }

  querySpec.taskType = taskPlan.taskType;
  querySpec.retrievalStrategy = taskPlan.retrievalStrategy;

  try {
    // ✅ CRITICAL: Ensure query_text is preserved in updatedQuerySpec
    // Use original message as fallback if query_text is missing
    if (!updatedQuerySpec.query_text || updatedQuerySpec.query_text.trim().length === 0) {
      logger.warn('⚠️ query_text is missing in updatedQuerySpec, preserving original message');
      updatedQuerySpec.query_text = message;
    }

    // Step 2: Layer 2 - Retrieve RAG Context (with mandatory merger)
    if (updateProgress) {
      await updateProgress({
        percentage: 40,
        step: ProgressStep.SEARCHING,
        message: 'Searching documents...',
        details: 'Retrieving relevant document segments'
      });
    }

    const cleanRAGContext = await retrieveRAGContext(
      message,
      {
        ...updatedQuerySpec,
        query_text: updatedQuerySpec.query_text || message, // Ensure query_text is always set
        taskType: taskPlan.taskType,
        retrievalStrategy: taskPlan.retrievalStrategy
      },
      routingDecision,
      {
        tenantId: user?.tenantId,
        docId: docIdFilter,
        maxResults: displayLimit,
        minScore: searchOptions.minScore ?? 0.6,
        searchType: searchMode === 'document' ? 'text' : (searchOptions.searchType || 'hybrid'),
        chunksIndex: searchOptions.chunksIndex,
        querySpec: {
          ...updatedQuerySpec,
          query_text: updatedQuerySpec.query_text || message, // Ensure query_text is always set
          taskType: taskPlan.taskType,
          retrievalStrategy: taskPlan.retrievalStrategy
        }
      }
    );

    // Step 3: Layer 3 - Generate Response (with conditional master-slave)
    if (updateProgress) {
      await updateProgress({
        percentage: 50,
        step: ProgressStep.PROCESSING,
        message: 'Generating response...',
        details: cleanRAGContext.chunks.length > 0
          ? `Processing ${cleanRAGContext.chunks.length} document segments`
          : 'Preparing response'
      });
    }

    let response = await generateResponse(
      message,
      cleanRAGContext,
      {
        ...updatedQuerySpec,
        taskType: taskPlan.taskType,
        retrievalStrategy: taskPlan.retrievalStrategy
      },
      {
        tenantId: user?.tenantId,
        conversationHistory,
        attachedDocuments: session.attachedDocuments || [],
        model: searchOptions.model || getDefaultModel(),
        progressCallback: updateProgress, // Pass progress callback for master-slave updates
        bucket: searchOptions.bucket
      }
    );

    // Step 4: Handle extraction and aggregation if needed
    if (taskPlan.requiresAggregation && response.sources && response.sources.length > 0) {
      if (taskPlan.taskType === 'AGGREGATION') {
        const extractionResult = await extractStructuredData({
          query: message,
          chunks: response.sources.map((s: any) => ({
            chunk_id: s.chunk_id,
            doc_id: s.doc_id,
            text: s.text,
            score: s.score
          })) as any[],
          extractionType: 'amounts'
        });

        if (extractionResult.extractedData && Array.isArray(extractionResult.extractedData) && extractionResult.extractedData.length > 0) {
          const aggregationResult = await aggregateData([extractionResult], 'sum');
          response.text = `${response.text}\n\n**Total Amount: $${aggregationResult.result.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**`;
        }
      }
    }

    // ✅ OPTIMIZATION: Update memory in background (fire-and-forget) to reduce response latency
    // Memory operations don't need to block the response - they can happen asynchronously
    const retrievedDocIds = response.documentMatches?.map((d: any) => d.doc_id || '').filter(Boolean) || [];

    // ✅ TypeScript fix: Capture sources array before async function to avoid type narrowing issues
    const sourcesToSave = response.sources && response.sources.length > 0 ? response.sources.slice(0, 10) : [];

    if (session.id && sourcesToSave.length > 0) {
      logger.info('💾 Scheduling background memory save:', {
        sessionId: session.id,
        sourcesCount: sourcesToSave.length,
        retrievedDocIdsCount: retrievedDocIds.length
      });

      // Fire and forget - don't await, let it run in background
      (async () => {
        try {
          // ✅ OPTIMIZATION: Process document saves in parallel using Promise.all
          // This reduces post-processing latency from minutes to seconds.
          const uniqueDocsToSave = new Map<string, any>();
          for (const s of sourcesToSave) {
            if (s.doc_id && !uniqueDocsToSave.has(s.doc_id)) {
              uniqueDocsToSave.set(s.doc_id, s);
            }
          }

          await Promise.all(Array.from(uniqueDocsToSave.values()).map(async (source) => {
            const docId = source.doc_id;
            try {
              const summary = source.text.substring(0, 500) + (source.text.length > 500 ? '...' : '');
              const keyFacts = extractKeyFacts(source.text);

              await addDocumentToMemory(
                session.id!,
                docId,
                source.original_file_name || 'Unknown',
                summary,
                keyFacts,
                message,
                {
                  score: source.score,
                  page_number: source.page_number,
                  section_title: source.section_title
                }
              );
            } catch (error) {
              const errorMessage = error instanceof Error ? error.message : String(error);
              logger.warn('Failed to add document to memory (background):', { docId, error: errorMessage });
              trackError({
                operation: 'memory_operation',
                errorType: 'non-retryable',
                errorMessage,
                timestamp: new Date(),
                context: { docId, operation: 'addDocumentToMemory' }
              });
            }
          }));

          logger.info(`✅ Background memory save complete (${uniqueDocsToSave.size} docs)`);
        } catch (error) {
          logger.error('❌ Background memory save failed:', error);
        }
      })().catch(err => logger.error('❌ Unhandled error in background memory save:', err));
    }

    return response;
  } catch (error) {
    logger.error('RAG response generation failed:', error);
    throw error;
  }
}

/**
 * Get or create a chat session
 */
export async function getOrCreateSession(
  userId: string,
  sessionId: string | undefined,
  message: string
): Promise<ChatSession | null> {
  const sessionRepo = AppDataSource.getRepository(ChatSession);
  const userRepo = AppDataSource.getRepository('User');

  if (sessionId) {
    const foundSession = await sessionRepo.findOne({
      where: {
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!foundSession) {
      return null;
    }
    return foundSession;
  } else {
    const user = await userRepo.findOne({ where: { id: userId } });
    if (!user) {
      return null;
    }

    const session = sessionRepo.create({
      user,
      title: message.substring(0, 50) + (message.length > 50 ? '...' : ''),
      status: 'active',
      messageCount: 0
    });
    return await sessionRepo.save(session);
  }
}

/**
 * Get conversation context and history
 */
export async function getConversationContext(
  sessionId: string | undefined,
  session: ChatSession
): Promise<{
  conversationContext: ConversationContext | undefined;
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>;
}> {
  const messageRepo = AppDataSource.getRepository(ChatMessage);
  let conversationContext: ConversationContext | undefined;
  let conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }> = [];

  if (sessionId) {
    const recentMessages = await messageRepo.find({
      where: { session: { id: sessionId } },
      order: { createdAt: 'ASC', id: 'ASC' }, // Strict deterministic order
      take: 30,
    });

    conversationHistory = recentMessages.map((msg) => ({
      type: msg.type,
      content: msg.content,
    }));

    conversationContext = {
      recentMessages: recentMessages.map((msg) => ({
        type: msg.type,
        content: msg.content,
        createdAt: msg.createdAt,
      })),
      attachedDocuments: session.attachedDocuments || [],
      activeDocuments: session.attachedDocuments || [],
    };
  } else if (session.attachedDocuments && session.attachedDocuments.length > 0) {
    conversationContext = {
      attachedDocuments: session.attachedDocuments,
      activeDocuments: session.attachedDocuments,
    };
  }

  return { conversationContext, conversationHistory };
}

/**
 * Determine document filter based on query spec and search mode
 */
function determineDocumentFilter(
  querySpec: QuerySpec,
  searchMode: string,
  session: ChatSession
): { docIdFilter: string | undefined; updatedQuerySpec: QuerySpec } {
  let docIdFilter: string | undefined;
  const updatedQuerySpec = { ...querySpec };

  if (querySpec.doc_refs && querySpec.doc_refs.length > 0) {
    docIdFilter = querySpec.doc_refs[0];
    logger.debug(`Using doc_ref from QuerySpec:`, {
      docId: docIdFilter,
      totalDocRefs: querySpec.doc_refs.length,
    });
  } else if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
    if (session.attachedDocuments.length === 1) {
      docIdFilter = session.attachedDocuments[0].docId;
      logger.debug(`Searching within attached document:`, {
        docName: session.attachedDocuments[0].docName,
        docId: docIdFilter
      });
    } else {
      docIdFilter = session.attachedDocuments[0].docId;
      if (!updatedQuerySpec.doc_refs) {
        updatedQuerySpec.doc_refs = [];
      }
      session.attachedDocuments.forEach(doc => {
        if (!updatedQuerySpec.doc_refs!.includes(doc.docId)) {
          updatedQuerySpec.doc_refs!.push(doc.docId);
        }
      });
      logger.debug(`Searching within ${session.attachedDocuments.length} attached documents:`, {
        docIds: updatedQuerySpec.doc_refs,
        docNames: session.attachedDocuments.map(d => d.docName)
      });
    }
  } else {
    logger.debug('Searching across all documents');
  }

  return { docIdFilter, updatedQuerySpec };
}

/**
 * Calculate search limits from options
 *
 * displayLimit drives the OpenSearch maxResults passed to retrieveRAGContext.
 * It must be high enough that each retrieval strategy (primary + ACE) returns
 * enough chunks to fill the full Jina pipeline (RERANKING_LIMITS.NORMAL = 400).
 *
 * Default raised from 20 → 400 to match RERANKING_LIMITS.NORMAL exactly.
 * This ensures the pipeline is never starved at the retrieval stage:
 *   OpenSearch (400) → Jina (400) → RLM (400) — zero gap at every hand-off.
 */
function calculateSearchLimits(searchOptions: any): { llmLimit: number; displayLimit: number } {
  const resolvedLlmLimit = typeof searchOptions.llmLimit === 'number' && Number.isFinite(searchOptions.llmLimit) && searchOptions.llmLimit > 0
    ? Math.floor(searchOptions.llmLimit)
    : 20;
  const resolvedDisplayLimitCandidate = typeof searchOptions.displayLimit === 'number' && Number.isFinite(searchOptions.displayLimit) && searchOptions.displayLimit > 0
    ? Math.floor(searchOptions.displayLimit)
    : Math.max((typeof searchOptions.maxResults === 'number' && Number.isFinite(searchOptions.maxResults) && searchOptions.maxResults > 0
      ? Math.floor(searchOptions.maxResults)
      : 400), 5); // Default raised from 20 → 400: matches RERANKING_LIMITS.NORMAL and MAX_RLM_CONTEXT_CHUNKS
  const llmLimit = Math.max(1, resolvedLlmLimit);
  const displayLimit = Math.max(llmLimit, resolvedDisplayLimitCandidate);

  return { llmLimit, displayLimit };
}

/**
 * Save messages to database
 * Includes comprehensive sanitization to prevent JSON serialization errors
 */
export async function saveMessages(
  session: ChatSession,
  userMessage: string,
  response: ChatResponse,
  userId: string,
  effectiveSearchOptions: any
): Promise<void> {
  await executeWithDbRetry(async () => {

    try {
      // Sanitize all data before creating entities
      logger.debug('🔧 Starting message sanitization:', {
        originalSourcesCount: response.sources?.length || 0,
        originalDocumentMatchesCount: response.documentMatches?.length || 0
      });

      let sanitizedSearchOptions = sanitizeSearchOptions(effectiveSearchOptions);
      let sanitizedActiveDocuments = sanitizeActiveDocuments(session.attachedDocuments);
      let sanitizedSources = sanitizeSources(response.sources);
      let sanitizedDocumentMatches = sanitizeDocumentMatches(response.documentMatches);
      let sanitizedUsage = sanitizeUsage(response.usage);

      logger.debug('🔧 After initial sanitization:', {
        sanitizedSourcesCount: sanitizedSources?.length || 0,
        sanitizedDocumentMatchesCount: sanitizedDocumentMatches?.length || 0
      });

      // Sanitize llmContextChunkIds - ensure it's a clean array of strings
      let sanitizedLlmContextChunkIds = Array.isArray(response.llmContextChunkIds)
        ? response.llmContextChunkIds
          .filter(id => id !== null && id !== undefined)
          .map(id => String(id))
        : undefined;

      // Apply deep sanitization as final pass to catch any edge cases
      // This ensures circular references, functions, and other non-serializable data are removed
      sanitizedSearchOptions = sanitizeForJSON(sanitizedSearchOptions);
      sanitizedActiveDocuments = sanitizeForJSON(sanitizedActiveDocuments);
      sanitizedSources = sanitizeForJSON(sanitizedSources);
      sanitizedDocumentMatches = sanitizeForJSON(sanitizedDocumentMatches);
      sanitizedUsage = sanitizeForJSON(sanitizedUsage);
      sanitizedLlmContextChunkIds = sanitizeForJSON(sanitizedLlmContextChunkIds);

      logger.debug('🔧 After deep sanitization:', {
        finalSourcesCount: sanitizedSources?.length || 0,
        finalDocumentMatchesCount: sanitizedDocumentMatches?.length || 0
      });

      // Validate JSON serialization before database save (catch issues early)
      // OPTIMIZATION: Combine into single stringify to reduce memory usage
      // Instead of 5 separate stringify calls (creates 5 copies), do one combined check
      try {
        // Single combined validation to reduce memory footprint
        const validationPayload = {
          searchOptions: sanitizedSearchOptions,
          activeDocuments: sanitizedActiveDocuments,
          sources: sanitizedSources,
          documentMatches: sanitizedDocumentMatches,
          usage: sanitizedUsage,
          llmContextChunkIds: sanitizedLlmContextChunkIds
        };
        JSON.stringify(validationPayload);
      } catch (jsonError: any) {
        logger.error('❌ JSON serialization test failed before database save:', {
          error: jsonError.message,
          stack: jsonError.stack,
          searchOptions: sanitizedSearchOptions ? Object.keys(sanitizedSearchOptions) : null,
          sourcesCount: sanitizedSources?.length,
          documentMatchesCount: sanitizedDocumentMatches?.length
        });
        throw new Error(`JSON serialization failed: ${jsonError.message}`);
      }

      // Create and save user message
      const userMsg = messageRepo.create({
        session,
        user: { id: userId } as any,
        type: 'user',
        content: userMessage,
        metadata: {
          searchOptions: sanitizedSearchOptions
        },
        activeDocuments: sanitizedActiveDocuments
      });

      await messageRepo.save(userMsg);
      logger.debug('✅ User message saved successfully');

      // Create and save AI message
      // Build metadata object separately to catch any serialization issues
      const aiMetadata = {
        model: response.model || 'unknown',
        usage: sanitizedUsage,
        searchOptions: sanitizedSearchOptions,
        documentMatches: sanitizedDocumentMatches,
        llmContextChunkIds: sanitizedLlmContextChunkIds
      };

      // Final validation and forced JSON serialization/parsing to ensure clean JSONB
      // This forces TypeORM to receive already-validated JSON that PostgreSQL will accept
      let finalSources: any = null;
      let finalMetadata: any = null;
      let finalActiveDocuments: any = null;

      try {
        // Force stringify/parse cycle to ensure clean JSON
        if (sanitizedSources) {
          const sourcesJson = JSON.stringify(sanitizedSources);
          finalSources = JSON.parse(sourcesJson);
          logger.debug(`✅ Sources validated: ${finalSources.length} sources`);
        }

        const metadataJson = JSON.stringify(aiMetadata);
        finalMetadata = JSON.parse(metadataJson);
        logger.debug('✅ Metadata validated');

        if (sanitizedActiveDocuments) {
          const activeDocsJson = JSON.stringify(sanitizedActiveDocuments);
          finalActiveDocuments = JSON.parse(activeDocsJson);
          logger.debug(`✅ Active documents validated: ${finalActiveDocuments.length} documents`);
        }
      } catch (jsonError: any) {
        logger.error('❌ Final JSON validation failed:', {
          error: jsonError.message,
          stack: jsonError.stack,
          sourcesCount: sanitizedSources?.length,
          documentMatchesCount: aiMetadata.documentMatches?.length,
          hasMetadata: !!aiMetadata,
          hasActiveDocuments: !!sanitizedActiveDocuments
        });
        throw new Error(`Final JSON validation failed: ${jsonError.message}`);
      }

      // Log final counts before save for debugging
      logger.info('💾 Attempting to save AI message:', {
        sourcesCount: finalSources?.length || 0,
        documentMatchesCount: finalMetadata?.documentMatches?.length || 0,
        hasMetadata: !!finalMetadata,
        hasActiveDocuments: !!finalActiveDocuments,
        contentLength: (response.text || '').length
      });

      const aiMsg = messageRepo.create({
        session,
        user: { id: userId } as any,
        type: 'assistant',
        content: response.text || '',
        sources: finalSources,
        metadata: finalMetadata,
        activeDocuments: finalActiveDocuments,
        createdAt: new Date(Date.now() + 1) // Force slight delay for sorting
      });

      // Try to save with detailed error logging
      try {
        await messageRepo.save(aiMsg);
        logger.debug('✅ AI message saved successfully');
      } catch (saveError: any) {
        // Enhanced error logging to identify which field is causing the issue
        logger.error('❌ Failed to save AI message - detailed diagnostics:', {
          error: saveError.message,
          errorName: saveError.name,
          sourcesCount: finalSources?.length || 0,
          sourcesSample: finalSources?.slice(0, 2).map((s: any) => ({
            chunk_id: s?.chunk_id?.substring(0, 50),
            doc_id: s?.doc_id?.substring(0, 50),
            textLength: s?.text?.length || 0,
            hasNullBytes: s?.text?.includes('\u0000'),
            hasInvalidChars: /[\uFFFE\uFFFF]/.test(s?.text || '')
          })),
          documentMatchesCount: finalMetadata?.documentMatches?.length || 0,
          metadataKeys: Object.keys(finalMetadata || {}),
          hasActiveDocuments: !!finalActiveDocuments,
          activeDocumentsCount: finalActiveDocuments?.length || 0
        });
        throw saveError;
      }

      // Update session
      session.messageCount += 2;
      session.lastMessageAt = new Date();
      await sessionRepo.save(session);

      logger.debug('✅ Session updated successfully');
    } catch (error: any) {
      // Enhanced error logging with context
      logger.error('❌ Failed to save messages to database:', {
        error: error.message,
        errorName: error.name,
        stack: error.stack,
        sessionId: session.id,
        userId: userId,
        hasResponse: !!response,
        responseModel: response?.model,
        hasSources: !!response?.sources,
        sourcesCount: response?.sources?.length,
        hasDocumentMatches: !!response?.documentMatches,
        documentMatchesCount: response?.documentMatches?.length,
        hasSearchOptions: !!effectiveSearchOptions,
        searchOptionsKeys: effectiveSearchOptions ? Object.keys(effectiveSearchOptions) : []
      });

      // Re-throw to let executeWithDbRetry handle retries
      throw error;
    }
  });
}

/**
 * Deep sanitize object for JSON serialization
 * Removes circular references, converts Dates, removes undefined/functions
 * This ensures all data can be safely stored in PostgreSQL JSONB columns
 */
function sanitizeForJSON(obj: any, seen = new WeakSet()): any {
  // Handle null/undefined
  if (obj === null || obj === undefined) {
    return null;
  }

  // Handle primitives
  if (typeof obj !== 'object') {
    return obj;
  }

  // Handle Date objects - convert to ISO string
  if (obj instanceof Date) {
    return obj.toISOString();
  }

  // Handle arrays
  if (Array.isArray(obj)) {
    return obj
      .filter(item => item !== undefined) // Remove undefined
      .map(item => sanitizeForJSON(item, seen));
  }

  // Handle circular references
  if (seen.has(obj)) {
    return '[Circular Reference]';
  }
  seen.add(obj);

  // Handle objects
  const sanitized: any = {};
  for (const [key, value] of Object.entries(obj)) {
    // Skip functions
    if (typeof value === 'function') {
      continue;
    }

    // Skip undefined values
    if (value === undefined) {
      continue;
    }

    // Recursively sanitize nested objects
    sanitized[key] = sanitizeForJSON(value, seen);
  }

  return sanitized;
}

/**
 * Sanitize search options for database storage
 * Extracts only serializable fields and sanitizes querySpec
 * EXPORTED for reuse in other services
 */
export function sanitizeSearchOptions(options: any): any {
  if (!options) return null;

  try {
    // Create a clean copy with only serializable fields
    const sanitized: any = {
      tenantId: options.tenantId,
      docId: options.docId,
      maxResults: options.maxResults,
      minScore: options.minScore,
      searchType: options.searchType,
      displayLimit: options.displayLimit,
      llmLimit: options.llmLimit
    };

    // Sanitize querySpec if present - extract only essential fields
    if (options.querySpec) {
      const querySpec = options.querySpec;
      sanitized.querySpec = {
        intent: querySpec.intent,
        query_text: querySpec.query_text,
        taskType: querySpec.taskType,
        retrievalStrategy: querySpec.retrievalStrategy,
        confidence: querySpec.confidence,
        notes: querySpec.notes,
        // Arrays - ensure they're clean
        parties: Array.isArray(querySpec.parties) ? querySpec.parties.filter(Boolean) : undefined,
        jurisdictions: Array.isArray(querySpec.jurisdictions) ? querySpec.jurisdictions.filter(Boolean) : undefined,
        countries: Array.isArray(querySpec.countries) ? querySpec.countries.filter(Boolean) : undefined,
        topics: Array.isArray(querySpec.topics) ? querySpec.topics.filter(Boolean) : undefined,
        doc_refs: Array.isArray(querySpec.doc_refs) ? querySpec.doc_refs.filter(Boolean) : undefined,
        case_names: Array.isArray(querySpec.case_names) ? querySpec.case_names.filter(Boolean) : undefined,
        memory_references: Array.isArray(querySpec.memory_references) ? querySpec.memory_references.filter(Boolean) : undefined,
        mustHaveEntities: Array.isArray(querySpec.mustHaveEntities) ? querySpec.mustHaveEntities.filter(Boolean) : undefined,
        // Simple objects
        date_range: querySpec.date_range ? {
          from_year: querySpec.date_range.from_year,
          to_year: querySpec.date_range.to_year,
          from_date: querySpec.date_range.from_date,
          to_date: querySpec.date_range.to_date
        } : undefined,
        filters: querySpec.filters ? {
          must_have_full_text: querySpec.filters.must_have_full_text,
          languages: Array.isArray(querySpec.filters.languages) ? querySpec.filters.languages.filter(Boolean) : undefined,
          doc_types: Array.isArray(querySpec.filters.doc_types) ? querySpec.filters.doc_types.filter(Boolean) : undefined,
          file_extensions: Array.isArray(querySpec.filters.file_extensions) ? querySpec.filters.file_extensions.filter(Boolean) : undefined
        } : undefined,
        // Routing decision - extract only serializable fields
        routing_decision: querySpec.routing_decision ? (
          typeof querySpec.routing_decision === 'string'
            ? querySpec.routing_decision
            : {
              needsRAG: querySpec.routing_decision.needsRAG,
              needsWeb: querySpec.routing_decision.needsWeb,
              useMemory: querySpec.routing_decision.useMemory,
              confidence: querySpec.routing_decision.confidence,
              reasoning: querySpec.routing_decision.reasoning
            }
        ) : undefined,
        // Simple string fields
        similar_to_doc_id: querySpec.similar_to_doc_id,
        filter_instructions: querySpec.filter_instructions,
        followupOn: querySpec.followupOn,
        limit: querySpec.limit
        // NOTE: We intentionally exclude complex nested objects like:
        // - activeTask (TaskPlan) - too complex, not needed for history
        // - Any other complex nested structures
      };

      // Remove undefined fields from querySpec
      Object.keys(sanitized.querySpec).forEach(key => {
        if (sanitized.querySpec[key] === undefined) {
          delete sanitized.querySpec[key];
        }
      });
    }

    // Remove undefined fields
    Object.keys(sanitized).forEach(key => {
      if (sanitized[key] === undefined) {
        delete sanitized[key];
      }
    });

    // Apply deep sanitization as final pass to catch any edge cases
    return sanitizeForJSON(sanitized);
  } catch (error) {
    logger.error('❌ Error sanitizing search options:', error);
    // Return minimal safe structure
    const fallback = {
      tenantId: options.tenantId,
      docId: options.docId,
      maxResults: options.maxResults,
      searchType: options.searchType
    };
    return sanitizeForJSON(fallback);
  }
}

/**
 * Sanitize usage object (ensure all values are numbers, not Dates or other types)
 * EXPORTED for reuse in other services
 */
export function sanitizeUsage(usage: any): any {
  if (!usage) return usage;

  return {
    inputTokens: typeof usage.inputTokens === 'number' ? usage.inputTokens : undefined,
    outputTokens: typeof usage.outputTokens === 'number' ? usage.outputTokens : undefined,
    totalTokens: typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined
  };
}

/**
 * Sanitize active documents (ensure uploadedAt is string, not Date)
 * EXPORTED for reuse in other services
 */
export function sanitizeActiveDocuments(docs: any[] | undefined): any[] | undefined {
  if (!docs || !Array.isArray(docs)) return [];

  const sanitized = docs
    .filter(doc => doc && doc.docId && doc.docName && doc.s3Key) // Remove invalid entries
    .map(doc => ({
      docId: String(doc.docId),
      docName: String(doc.docName),
      s3Key: String(doc.s3Key),
      uploadedAt: doc.uploadedAt instanceof Date
        ? doc.uploadedAt.toISOString()
        : (typeof doc.uploadedAt === 'string' ? doc.uploadedAt : new Date().toISOString())
    }));

  // Apply deep sanitization as final pass to catch any edge cases
  return sanitizeForJSON(sanitized) as any[] | undefined;
}

/**
 * Sanitize sources to remove null bytes and other problematic characters
 * EXPORTED for reuse in other services
 */
export function sanitizeSources(sources: any[] | undefined): any[] | undefined {
  if (!sources) return sources;

  // Limit sources to prevent PostgreSQL JSONB size issues AND Node.js heap issues
  // Crucial for performance of history fetching
  const MAX_SOURCES = 300;
  const sourcesToProcess = sources.length > MAX_SOURCES
    ? sources.slice(0, MAX_SOURCES)
    : sources;

  if (sources.length > MAX_SOURCES) {
    logger.warn(`⚠️ Limiting sources from ${sources.length} to ${MAX_SOURCES} to prevent JSONB size issues`);
  }

  const sanitized = sourcesToProcess
    .filter(source => source !== null && source !== undefined) // Remove null/undefined
    .map(source => {
      try {
        // Ensure all values are properly typed and sanitized
        // CRITICAL: Sanitize all string fields to remove any characters PostgreSQL JSONB might reject
        const cleaned = {
          chunk_id: source.chunk_id ? sanitizeSourceText(String(source.chunk_id)) : '',
          doc_id: source.doc_id ? sanitizeSourceText(String(source.doc_id)) : '',
          original_file_name: source.original_file_name
            ? sanitizeSourceText(String(source.original_file_name))
            : undefined,
          s3_url: source.s3_url
            ? sanitizeSourceText(String(source.s3_url))
            : undefined,
          s3_key: source.s3_key
            ? sanitizeSourceText(String(source.s3_key))
            : undefined,
          text: sanitizeSourceText(source.text?.substring(0, 10000)), // Increased limit for accuracy
          score: typeof source.score === 'number' && !isNaN(source.score)
            ? Number(source.score)
            : 0,
          page_number: typeof source.page_number === 'number' && !isNaN(source.page_number)
            ? Math.floor(Number(source.page_number))
            : undefined,
          section_title: source.section_title
            ? sanitizeSourceText(String(source.section_title))
            : undefined,
          clause_number: source.clause_number
            ? sanitizeSourceText(String(source.clause_number))
            : undefined,
          source_context: source.source_context
            ? sanitizeSourceText(String(source.source_context))
            : undefined
        };

        // Remove undefined values to reduce JSON size
        Object.keys(cleaned).forEach(key => {
          if (cleaned[key as keyof typeof cleaned] === undefined) {
            delete cleaned[key as keyof typeof cleaned];
          }
        });

        return cleaned;
      } catch (error) {
        logger.warn('⚠️ Error sanitizing source, skipping:', error);
        return null;
      }
    })
    .filter(source => source !== null); // Remove failed sanitizations

  // Apply deep sanitization as final pass to catch any edge cases
  return sanitizeForJSON(sanitized) as any[] | undefined;
}

/**
 * Sanitize documentMatches text as well
 * EXPORTED for reuse in other services
 */
export function sanitizeDocumentMatches(matches: any[] | undefined): any[] | undefined {
  if (!matches) return matches;

  // Limit documentMatches to prevent PostgreSQL JSONB size issues
  const MAX_DOCUMENT_MATCHES = 100;
  const matchesToProcess = matches.length > MAX_DOCUMENT_MATCHES
    ? matches.slice(0, MAX_DOCUMENT_MATCHES)
    : matches;

  if (matches.length > MAX_DOCUMENT_MATCHES) {
    logger.warn(`⚠️ Limiting documentMatches from ${matches.length} to ${MAX_DOCUMENT_MATCHES} to prevent JSONB size issues`);
  }

  const filtered = matchesToProcess
    .filter(match => match !== null && match !== undefined)
    .map(match => {
      try {
        // Limit topSnippets per match
        const MAX_SNIPPETS_PER_MATCH = 5;
        const topSnippets = Array.isArray(match.topSnippets)
          ? match.topSnippets
            .slice(0, MAX_SNIPPETS_PER_MATCH) // Limit snippets per match
            .filter((snippet: any) => snippet !== null && snippet !== undefined)
            .map((snippet: any) => {
              const sanitized = {
                chunk_id: snippet.chunk_id ? String(snippet.chunk_id) : '',
                text: sanitizeSourceText(snippet.text),
                score: typeof snippet.score === 'number' ? snippet.score : undefined,
                page_number: typeof snippet.page_number === 'number' ? snippet.page_number : undefined,
                section_title: snippet.section_title ? String(snippet.section_title) : undefined,
                clause_number: snippet.clause_number ? String(snippet.clause_number) : undefined
              };
              // Remove undefined values
              Object.keys(sanitized).forEach(key => {
                if (sanitized[key as keyof typeof sanitized] === undefined) {
                  delete sanitized[key as keyof typeof sanitized];
                }
              });
              return sanitized;
            })
          : [];

        // ✅ FIX: Preserve enhanced fields from EnhancedDocumentMatch
        const sanitized: any = {
          doc_id: match.doc_id ? String(match.doc_id) : undefined,
          original_file_name: match.original_file_name ? String(match.original_file_name) : undefined,
          s3_url: match.s3_url ? String(match.s3_url) : undefined,
          s3_key: match.s3_key ? String(match.s3_key) : undefined,
          bestScore: typeof match.bestScore === 'number' ? match.bestScore : 0,
          totalMatches: typeof match.totalMatches === 'number' ? match.totalMatches : 0,
          pageNumbers: Array.isArray(match.pageNumbers)
            ? match.pageNumbers.filter((p: any) => typeof p === 'number').map((p: number) => Number(p))
            : [],
          topSnippets
        };

        // ✅ FIX: Preserve enhanced ranking fields
        if (match.relevanceTier !== undefined) {
          sanitized.relevanceTier = String(match.relevanceTier);
        }
        if (typeof match.compositeScore === 'number') {
          sanitized.compositeScore = match.compositeScore;
        }
        if (typeof match.verified === 'boolean') {
          sanitized.verified = match.verified;
        }

        // ✅ FIX: Preserve pageSegments (limit size to prevent JSONB issues)
        if (Array.isArray(match.pageSegments) && match.pageSegments.length > 0) {
          sanitized.pageSegments = match.pageSegments.slice(0, 20).map((seg: any) => ({
            startPage: typeof seg.startPage === 'number' ? seg.startPage : undefined,
            endPage: typeof seg.endPage === 'number' ? seg.endPage : undefined,
            pageCount: typeof seg.pageCount === 'number' ? seg.pageCount : undefined
          })).filter((seg: any) => seg.startPage !== undefined);
        }

        // ✅ FIX: Preserve sectionSegments (limit size)
        if (Array.isArray(match.sectionSegments) && match.sectionSegments.length > 0) {
          sanitized.sectionSegments = match.sectionSegments.slice(0, 10).map((seg: any) => ({
            section_title: seg.section_title ? String(seg.section_title) : undefined,
            pageCount: typeof seg.pageCount === 'number' ? seg.pageCount : undefined,
            chunkCount: typeof seg.chunkCount === 'number' ? seg.chunkCount : undefined
          })).filter((seg: any) => seg.section_title !== undefined);
        }

        // ✅ FIX: Preserve verificationResult (simplified)
        if (match.verificationResult && typeof match.verificationResult === 'object') {
          sanitized.verificationResult = {
            verified: typeof match.verificationResult.verified === 'boolean'
              ? match.verificationResult.verified
              : undefined,
            confidence: typeof match.verificationResult.confidence === 'number'
              ? match.verificationResult.confidence
              : undefined
          };
          // Remove if no useful data
          if (sanitized.verificationResult.verified === undefined &&
            sanitized.verificationResult.confidence === undefined) {
            delete sanitized.verificationResult;
          }
        }

        // Remove undefined values to reduce JSON size
        Object.keys(sanitized).forEach(key => {
          if (sanitized[key] === undefined) {
            delete sanitized[key];
          }
        });

        return sanitized;
      } catch (error) {
        logger.warn('⚠️ Error sanitizing document match, skipping:', error);
        return null;
      }
    })
    .filter(match => match !== null);

  // Apply deep sanitization as final pass to catch any edge cases
  return sanitizeForJSON(filtered) as any[] | undefined;
}

