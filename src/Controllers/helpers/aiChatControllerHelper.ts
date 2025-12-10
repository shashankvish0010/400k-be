/**
 * AI Chat Controller Helper
 * 
 * Handles business logic for web search, memory responses, and RAG responses
 * Separated from controller for clean architecture
 */

import { Request } from 'express';
import { ChatSession } from '../../Database/models/ChatSession';
import { ChatMessage } from '../../Database/models/ChatMessage';
import { AppDataSource } from '../../Database/config/database';
import { RoutingDecision } from '../../types/ragTypes';
import { QuerySpec, ConversationContext } from '../../types/queryTransformation';
import { ChatResponse } from '../../services/aiService';
import { 
  getRelevantMemory, 
  addDocumentToMemory, 
  addToQueryHistory,
  getDocumentsFromMemory 
} from '../../services/memoryService';
import { sanitizeSourceText } from '../../utils/sourceUtils';
import { trackError } from '../../services/monitoringService';
import { getDefaultModel } from '../../utils/modelUtils';
import logger from '../../utils/logger';
import aiService from '../../services/aiService';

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
  user: AuthenticatedRequest['user']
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
        const { searchChunksHybrid } = await import('../../services/searchService');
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
        ragContext: ragContext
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
  searchMode: string = 'all'
): Promise<ChatResponse> {
  logger.info('Performing RAG with clean architecture');
  
  // Import new services (will be created)
  const { retrieveRAGContext } = await import('../../services/retrievalService');
  const { generateResponse } = await import('../../services/responseGenerationService');
  
  // Determine document filter
  const { docIdFilter, updatedQuerySpec } = determineDocumentFilter(
    querySpec,
    searchMode,
    session
  );

  const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);

  // Step 1: Task Planning
  const { planTask } = await import('../../services/taskPlanningService');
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
    const { querySpecStateManager } = await import('../../services/querySpecStateManager');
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
        querySpec: {
          ...updatedQuerySpec,
          query_text: updatedQuerySpec.query_text || message, // Ensure query_text is always set
          taskType: taskPlan.taskType,
          retrievalStrategy: taskPlan.retrievalStrategy
        }
      }
    );

    // Step 3: Layer 3 - Generate Response (with conditional master-slave)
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
        model: searchOptions.model || getDefaultModel()
      }
    );

    // Step 4: Handle extraction and aggregation if needed
    if (taskPlan.requiresAggregation && response.sources && response.sources.length > 0) {
      const { extractStructuredData } = await import('../../services/extractionService');
      const { aggregateData } = await import('../../services/aggregationService');
      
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

    // Step 5: Update memory with retrieved documents
    const retrievedDocIds = response.documentMatches?.map((d: any) => d.doc_id || '').filter(Boolean) || [];
    
    if (session.id && response.sources && response.sources.length > 0) {
      logger.info('💾 Saving documents to memory:', {
        sessionId: session.id,
        sourcesCount: response.sources.length,
        retrievedDocIdsCount: retrievedDocIds.length
      });
      
      const savedDocIds = new Set<string>();
      
      for (const source of response.sources.slice(0, 10)) {
        const docId = source.doc_id;
        if (!docId || savedDocIds.has(docId)) continue;
        
        try {
          const summary = source.text.substring(0, 500) + (source.text.length > 500 ? '...' : '');
          const keyFacts = extractKeyFacts(source.text);
          
          await addDocumentToMemory(
            session.id,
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
          
          savedDocIds.add(docId);
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.warn('Failed to add document to memory:', { docId, error: errorMessage });
          trackError({
            operation: 'memory_operation',
            errorType: 'non-retryable',
            errorMessage,
            timestamp: new Date(),
            context: { docId, operation: 'addDocumentToMemory' }
          });
        }
      }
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
      order: { createdAt: 'ASC' },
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
 */
function calculateSearchLimits(searchOptions: any): { llmLimit: number; displayLimit: number } {
  const resolvedLlmLimit = typeof searchOptions.llmLimit === 'number' && Number.isFinite(searchOptions.llmLimit) && searchOptions.llmLimit > 0
    ? Math.floor(searchOptions.llmLimit)
    : 20;
  const resolvedDisplayLimitCandidate = typeof searchOptions.displayLimit === 'number' && Number.isFinite(searchOptions.displayLimit) && searchOptions.displayLimit > 0
    ? Math.floor(searchOptions.displayLimit)
    : Math.max((typeof searchOptions.maxResults === 'number' && Number.isFinite(searchOptions.maxResults) && searchOptions.maxResults > 0
        ? Math.floor(searchOptions.maxResults)
        : 20), 5);
  const llmLimit = Math.max(1, resolvedLlmLimit);
  const displayLimit = Math.max(llmLimit, resolvedDisplayLimitCandidate);

  return { llmLimit, displayLimit };
}

/**
 * Save messages to database
 */
export async function saveMessages(
  session: ChatSession,
  userMessage: string,
  response: ChatResponse,
  userId: string,
  effectiveSearchOptions: any
): Promise<void> {
  const messageRepo = AppDataSource.getRepository(ChatMessage);
  const sessionRepo = AppDataSource.getRepository(ChatSession);

  const userMsg = messageRepo.create({
    session,
    user: { id: userId } as any,
    type: 'user',
    content: userMessage,
    metadata: { searchOptions: effectiveSearchOptions },
    activeDocuments: session.attachedDocuments || []
  });
  await messageRepo.save(userMsg);

  const aiMsg = messageRepo.create({
    session,
    user: { id: userId } as any,
    type: 'assistant',
    content: response.text,
    sources: sanitizeSources(response.sources),
    metadata: {
      model: response.model,
      usage: response.usage,
      searchOptions: effectiveSearchOptions,
      documentMatches: sanitizeDocumentMatches(response.documentMatches),
      llmContextChunkIds: response.llmContextChunkIds
    },
    activeDocuments: session.attachedDocuments || []
  });
  await messageRepo.save(aiMsg);

  session.messageCount += 2;
  session.lastMessageAt = new Date();
  await sessionRepo.save(session);
}

/**
 * Sanitize sources to remove null bytes and other problematic characters
 */
function sanitizeSources(sources: any[] | undefined): any[] | undefined {
  if (!sources) return sources;
  return sources.map(source => ({
    ...source,
    text: sanitizeSourceText(source.text)
  }));
}

/**
 * Sanitize documentMatches text as well
 */
function sanitizeDocumentMatches(matches: any[] | undefined): any[] | undefined {
  if (!matches) return matches;
  return matches.map(match => ({
    ...match,
    topSnippets: match.topSnippets?.map((snippet: any) => ({
      ...snippet,
      text: sanitizeSourceText(snippet.text)
    }))
  }));
}

