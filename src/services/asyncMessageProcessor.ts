import { AppDataSource } from '../Database/config/database';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { 
  updateProcessingState,
  completeProcessingState,
  failProcessingState,
  updateQuerySpec
} from './processingStateService';
import { routeQuery } from './queryRouterService';
import { transformQuery, logQueryTransformation } from './queryTransformationService';
import { performMultiLoopSearch } from './multiLoopRagService';
import { 
  getRelevantMemory, 
  addDocumentToMemory, 
  addToQueryHistory,
  getDocumentsFromMemory 
} from './memoryService';
import { sanitizeSourceText } from '../utils/sourceUtils';
import { 
  sanitizeSearchOptions, 
  sanitizeActiveDocuments, 
  sanitizeSources, 
  sanitizeDocumentMatches as sanitizeDocumentMatchesHelper, 
  sanitizeUsage 
} from '../Controllers/helpers/aiChatControllerHelper';
import { trackError } from './monitoringService';
import { getDefaultModel } from '../utils/modelUtils';
import logger from '../utils/logger';
import { querySpecStateManager } from './querySpecStateManager';
import aiService from './aiService';
import { ConversationContext } from '../types/queryTransformation';
import { unifiedQueryAnalysis } from './unifiedQueryAnalysisService';
import { validateQuery } from './queryValidationService';
import { planTask } from './taskPlanningService';
import { preprocessQuery } from './queryModificationGatekeeper';
import { searchChunksHybrid } from './searchService';

interface ProcessMessageParams {
  processingId: string;
  message: string;
  userId: string;
  sessionId: string | undefined;
  searchMode: string;
  searchOptions: any;
  tenantId?: string;
}

/**
 * Extract key facts from text (simplified)
 */
function extractKeyFacts(text: string): string[] {
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 20);
  return sentences.slice(0, 5).map(s => s.trim());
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
    return true;
  }
  const filterKeywords = [
    'filter', 'sort', 'analyze', 'compare', 'summarize', 'extract',
    'find', 'show', 'list', 'which', 'what are', 'details', 'specific',
    'from these', 'from those', 'in these', 'in those', 'among these'
  ];
  const queryLower = query.toLowerCase();
  return filterKeywords.some(keyword => queryLower.includes(keyword)) ||
         ['page', 'section', 'clause', 'paragraph', 'quote', 'exact', 'precise']
           .some(keyword => queryLower.includes(keyword));
}

/**
 * Determine document filter based on query spec and search mode
 */
function determineDocumentFilter(
  querySpec: any,
  searchMode: string,
  session: ChatSession
): { docIdFilter: string | undefined; updatedQuerySpec: any } {
  let docIdFilter: string | undefined;
  const updatedQuerySpec = { ...querySpec };
  
  if (querySpec.doc_refs && querySpec.doc_refs.length > 0) {
    docIdFilter = querySpec.doc_refs[0];
  } else if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
    if (session.attachedDocuments.length === 1) {
      docIdFilter = session.attachedDocuments[0].docId;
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
    }
  }

  return { docIdFilter, updatedQuerySpec };
}

/**
 * Calculate search limits from options
 */
function calculateSearchLimits(searchOptions: any): { llmLimit: number; displayLimit: number } {
  const llmLimit = searchOptions.llmLimit || 15;
  const displayLimit = searchOptions.displayLimit || 30;
  return { llmLimit, displayLimit };
}

/**
 * Handle no context scenario
 */
async function handleNoContextScenario(
  message: string,
  functionCalled: any,
  tenantId: string | undefined,
  response: any
): Promise<any> {
  logger.warn('No RAG context found - returning no results message');
  
  if (!response.text || response.text.trim() === '') {
    try {
      const simpleResponse = await aiService.simpleChat(
        `The user asked: "${message}". I searched the document database but found no relevant documents matching this query. Provide a helpful, polite response explaining that no documents were found matching their query.`,
        {
          tenantId,
          model: 'gpt-5-chat-latest',
          temperature: 0.7
        }
      );
      response.text = simpleResponse.text;
      response.model = simpleResponse.model;
    } catch (error) {
      logger.error('Failed to generate no-results message:', error);
      response.text = "I couldn't find any documents matching your query in the database. Please try rephrasing your question or check if the documents you're looking for have been uploaded and processed.";
    }
  }
  
  response.sources = [];
  response.documentMatches = [];
  response.llmContextChunkIds = [];
  response.similarFiles = [];
  response.processingInfo = undefined;

  return response;
}

/**
 * Get conversation context and history
 */
async function getConversationContext(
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
 * Process message asynchronously with state updates
 */
export async function processMessageAsync(params: ProcessMessageParams): Promise<void> {
  const { processingId } = params;

  try {
    // Process in background (no timeout needed since this is async)
    await processMessageInternal(params);
  } catch (error: any) {
    logger.error(`❌ Error processing message ${processingId}:`, error);
    
    // Update state to failed
    try {
      await failProcessingState(processingId, error);
    } catch (stateError) {
      logger.error(`Failed to update processing state to failed:`, stateError);
    }
    
    // Don't rethrow - error is logged and state is updated
    // Background processing should not crash the application
  }
}

/**
 * Internal processing function
 */
async function processMessageInternal(params: ProcessMessageParams): Promise<void> {
  const { processingId, message, userId, sessionId, searchMode, searchOptions, tenantId } = params;
  
  const sessionRepo = AppDataSource.getRepository(ChatSession);
  const messageRepo = AppDataSource.getRepository(ChatMessage);
  
  try {
    // Get session
    const session = sessionId 
      ? await sessionRepo.findOne({ where: { id: sessionId } })
      : null;
    
    if (!session) {
      throw new Error('Session not found');
    }

    // Update state: Analyzing
    await updateProcessingState(processingId, 'analyzing', 'Understanding your question', 10);

    // Parallel: Fetch conversation context and memory simultaneously
    const [contextResult, memoryContext] = await Promise.all([
      getConversationContext(sessionId, session),
      sessionId ? getRelevantMemory(sessionId, message).catch(err => {
        logger.warn('Memory retrieval failed, continuing without memory:', err);
        return null;
      }) : Promise.resolve(null)
    ]);

    const { conversationContext, conversationHistory } = contextResult;

    // Validate query (gatekeeper) - check if query is valid before processing
    const validationResult = await validateQuery(message);
    if (!validationResult.isValid) {
      logger.info('🚫 Query validation failed, returning validation response:', {
        reason: validationResult.reason,
        category: validationResult.category
      });
      
      // Update state with validation failure
      await updateProcessingState(
        processingId, 
        'completed', 
        validationResult.response || 'Query validation failed',
        100
      );
      
      // Save validation response as a message
      const validationResponse = {
        text: validationResult.response || 'I cannot process this type of query.',
        model: getDefaultModel(),
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0
        },
        sources: [],
        documentMatches: []
      };
      
      // Save assistant message
      const assistantMessage = messageRepo.create({
        session,
        user: { id: userId } as any,
        type: 'assistant',
        content: validationResponse.text,
        metadata: {
          model: validationResponse.model,
          usage: validationResponse.usage
        }
      });
      await messageRepo.save(assistantMessage);
      
      // Complete processing state
      await completeProcessingState(processingId, {
        response: validationResponse.text,
        model: validationResponse.model,
        sources: [],
        documentMatches: []
      });
      
      return; // Exit early, don't process invalid query
    }

    // ✅ GATEKEEPER: Preprocess query to handle modifications
    // This ensures the rest of the system receives a clean, executable query
    const modificationResult = await preprocessQuery(message, conversationHistory, sessionId);
    const effectiveQuery = modificationResult.modifiedQuery;
    
    if (modificationResult.isModification) {
      logger.info('🔄 Gatekeeper: Query modification applied', {
        originalQuery: modificationResult.originalQuery?.substring(0, 100),
        modifiedQuery: effectiveQuery.substring(0, 100),
        modificationType: modificationResult.modificationType,
        confidence: modificationResult.confidence
      });
    }

    // Check if unified query analysis is enabled
    let useUnifiedAnalysis = process.env.USE_UNIFIED_QUERY_ANALYSIS === 'true';
    
    let routingDecision: any;
    let querySpec: any;

    if (useUnifiedAnalysis) {
      try {
        // ✅ Use effectiveQuery (modified or original) instead of original message
        const unifiedResult = await unifiedQueryAnalysis(
          effectiveQuery,
          sessionId,
          conversationContext,
          conversationHistory,
          searchMode,
          memoryContext  // Pass pre-fetched memory
        );
        routingDecision = unifiedResult.routing;
        querySpec = unifiedResult.querySpec;
        logger.info('✅ Used unified query analysis');
      } catch (error) {
        logger.warn('⚠️ Unified query analysis failed, falling back:', error);
        useUnifiedAnalysis = false;
      }
    }

    if (!useUnifiedAnalysis) {
      // Check for filter refinements (fallback keyword-based detection)
      // NOTE: This is a fallback - unified analysis should handle this semantically
      const conversationHistoryForDetection = conversationHistory.map(m => ({
        type: m.type,
        content: m.content
      }));
      const lowerQuery = message.toLowerCase();
      // Enhanced keywords to catch query modification patterns
      const filterKeywords = ['only show', 'just show', 'filter out', 'exclude', 'remove', 'get rid of', 'drop', 'don\'t require', 'no longer require'];
      const sortKeywords = ['sort by', 'order by', 'arrange by'];
      const isFilterRefinement = filterKeywords.some(kw => lowerQuery.includes(kw));
      const isSortRefinement = sortKeywords.some(kw => lowerQuery.includes(kw));
      
      if ((isFilterRefinement || isSortRefinement) && sessionId) {
        const previousState = querySpecStateManager.getActiveState(sessionId);
        if (previousState) {
          logger.info('🔄 Filter refinement detected');
          const mutatedQuerySpec = querySpecStateManager.applyFilterRefinement(sessionId, message);
          if (mutatedQuerySpec) {
            querySpec = mutatedQuerySpec;
            routingDecision = {
              needsExternalRAG: true,
              needsWebSearch: false,
              useMemory: false,
              confidence: 0.9,
              reasoning: 'Filter refinement - re-running search with updated filters'
            };
          }
        }
      }
      
      if (!querySpec) {
        // Update state: Routing
        await updateProcessingState(processingId, 'analyzing', 'Analyzing your query', 20);
        
        // Step 1: Query Router - use effectiveQuery (modified or original)
        routingDecision = await routeQuery(effectiveQuery, sessionId, conversationHistory, searchMode);
        logger.info('🔀 Routing decision:', {
          needsRAG: routingDecision.needsExternalRAG,
          needsWeb: routingDecision.needsWebSearch,
          useMemory: routingDecision.useMemory,
        });

        // Step 2: Query Transformation - use effectiveQuery (modified or original)
        querySpec = await transformQuery(effectiveQuery, conversationContext);
      }
      
      // Add routing decision to QuerySpec
      querySpec.routing_decision = {
        needsRAG: routingDecision.needsExternalRAG,
        needsWeb: routingDecision.needsWebSearch,
        useMemory: routingDecision.useMemory,
        confidence: routingDecision.confidence,
        reasoning: routingDecision.reasoning
      };
      querySpec.memory_references = routingDecision.memoryReferences || [];
      querySpec.filter_instructions = routingDecision.filterInstructions;
    }

    // Update query spec in processing state
    await updateQuerySpec(processingId, querySpec);

    const refinedQuery = querySpec.query_text || effectiveQuery;
    
    let response: any = {
      text: '',
      model: 'none',
      sources: [],
      documentMatches: [],
      llmContextChunkIds: []
    };
    let effectiveSearchOptions = searchOptions;
    let usedRAG = false;
    let retrievedDocIds: string[] = [];
    
    if (searchMode === 'web') {
      // Update state: Generating
      await updateProcessingState(processingId, 'generating', 'Generating response', 80);
      
      logger.info('Using simple GPT search (web mode)');
      response = await aiService.simpleChat(effectiveQuery, {
        tenantId,
        model: 'gpt-5-chat-latest',
        reasoning: { effort: 'minimal' },
        text: { verbosity: 'medium' },
        ...searchOptions
      });
    } else if (routingDecision.needsWebSearch) {
      // Safety override
      const modeName = searchMode === 'document' ? 'document' : 'database/all';
      logger.warn(`🚨 ${modeName} mode: Routing suggested web search, forcing RAG instead.`);
      routingDecision.needsWebSearch = false;
      if (!routingDecision.needsExternalRAG && !routingDecision.useMemory) {
        routingDecision.needsExternalRAG = true;
      }
      routingDecision.reasoning = `${modeName} mode override: ${routingDecision.reasoning} (web search disabled)`;
      if (querySpec) {
        querySpec.routing_decision = {
          needsRAG: routingDecision.needsExternalRAG,
          needsWeb: false,
          useMemory: routingDecision.useMemory,
          confidence: routingDecision.confidence,
          reasoning: routingDecision.reasoning
        };
      }
    } else if (routingDecision.useMemory && !routingDecision.needsExternalRAG) {
      // Update state: Processing
      await updateProcessingState(processingId, 'processing', 'Processing information', 50);
      
      logger.info('Answering from memory');
      const memoryContext = sessionId ? await getRelevantMemory(sessionId, effectiveQuery) : null;
      
      if (memoryContext && memoryContext.documents.length > 0) {
        const memoryDocs = (routingDecision.memoryReferences && routingDecision.memoryReferences.length > 0 && sessionId)
          ? await getDocumentsFromMemory(sessionId, routingDecision.memoryReferences)
          : memoryContext.documents;

        const needsDocumentContext = await shouldUseDocumentContext(
          effectiveQuery,
          memoryDocs,
          routingDecision.filterInstructions
        );

        let ragContext: any = null;
        let searchResults: any[] = [];
        
        if (needsDocumentContext) {
          logger.info('📚 Document context needed - searching OpenSearch');
          
          const docIds = memoryDocs.map(doc => doc.docId);
          
          try {
            const queryVector = await aiService.embed(effectiveQuery);
            const vector = Array.isArray(queryVector) ? queryVector[0].vector : queryVector.vector;
            
            searchResults = await searchChunksHybrid(
              vector,
              effectiveQuery,
              {
                size: 20,
                tenantId,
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
            }
            return text;
          }).join('\n\n---\n\n');
          
          memoryContextText = `${memoryContextText}\n\n## Recent Query History (with document sources):\n${historyText}`;
        }

        if (ragContext && ragContext.chunks.length > 0) {
          const ragText = ragContext.chunks.map((chunk: any, idx: number) => 
            `[Document: ${chunk.original_file_name || chunk.doc_id}, Page ${chunk.page_number || 'N/A'}]\n${chunk.text?.substring(0, 500) || ''}`
          ).join('\n\n---\n\n');
          
          memoryContextText = `${memoryContextText}\n\n## Detailed Document Content:\n${ragText}`;
        }

        // Update state: Generating
        await updateProcessingState(processingId, 'generating', 'Generating response', 80);
        
        response = await aiService.chatWithMemory(
          effectiveQuery,
          memoryContextText,
          conversationHistory,
          {
            tenantId,
            model: searchOptions.model || getDefaultModel(),
            ...searchOptions
          }
        );
      }
    } else if (routingDecision.needsExternalRAG) {
      // Update state: Searching
      await updateProcessingState(processingId, 'searching', 'Searching relevant documents', 40);
      
      logger.info('Performing enhanced RAG with task planning');
      usedRAG = true;
      
      // Parallel: These operations are independent
      const [{ docIdFilter, updatedQuerySpec }, { llmLimit, displayLimit }] = await Promise.all([
        Promise.resolve(determineDocumentFilter(querySpec, searchMode, session)),
        Promise.resolve(calculateSearchLimits(searchOptions))
      ]);

      // Step 1: Task Planning (depends on querySpec, which is ready) - use effectiveQuery
      const taskPlan = await planTask(effectiveQuery, querySpec, conversationContext);
      logger.info('📋 Task plan created:', {
        taskType: taskPlan.taskType,
        retrievalStrategy: taskPlan.retrievalStrategy,
      });
      
      if (sessionId && taskPlan.taskType !== 'FILTER_REFINEMENT' && taskPlan.taskType !== 'SORT_REFINEMENT') {
        querySpecStateManager.setActiveState(sessionId, querySpec, taskPlan);
      }
      
      querySpec.taskType = taskPlan.taskType;
      querySpec.retrievalStrategy = taskPlan.retrievalStrategy;

      // Update state: Processing
      await updateProcessingState(processingId, 'processing', 'Processing information', 60);

      // Step 2: Enhanced RAG - use effectiveQuery
      try {
        response = await aiService.chatWithEnhancedRAG(effectiveQuery, {
          ...searchOptions,
          tenantId,
          docId: docIdFilter,
          maxResults: displayLimit,
          displayLimit,
          llmLimit,
          minScore: searchOptions.minScore ?? 0.6,
          querySpec: {
            ...updatedQuerySpec,
            taskType: taskPlan.taskType,
            retrievalStrategy: taskPlan.retrievalStrategy
          },
          conversationHistory,
          taskPlan,
          rerankerMinScore: searchOptions.rerankerMinScore ?? 0.6,
          useDynamicLimit: searchOptions.useDynamicLimit !== false,
          maxDynamicLimit: searchOptions.maxDynamicLimit || Math.max(displayLimit, 30)
        }, {
          model: searchOptions.model || getDefaultModel(),
          ...searchOptions
        });

        retrievedDocIds = response.documentMatches?.map((d: any) => d.doc_id || '').filter(Boolean) || [];
      } catch (enhancedError) {
        logger.warn('Enhanced RAG failed, falling back to multi-loop:', enhancedError);
        
        // Update state: Searching (fallback)
        await updateProcessingState(processingId, 'searching', 'Finding information', 50);
        
        const effectiveSearchType = searchMode === 'document' 
          ? 'text'
          : (searchOptions.searchType || 'hybrid');
        
        const multiLoopResults = await performMultiLoopSearch(effectiveQuery, {
          tenantId,
          docId: docIdFilter,
          maxResults: displayLimit,
          minScore: searchOptions.minScore ?? 0.6,
          searchType: effectiveSearchType,
          querySpec: updatedQuerySpec,
          exactMatchThreshold: 0.85,
          relatedMatchThreshold: 0.70,
          similarMatchThreshold: 0.60
        });

        const allResults = [
          ...multiLoopResults.exactMatches,
          ...multiLoopResults.relatedMatches,
          ...multiLoopResults.similarDocuments
        ];

        const docMap = new Map<string, typeof allResults[0]>();
        for (const result of allResults) {
          const docId = result.doc_id;
          if (!docId) continue;
          
          const existing = docMap.get(docId);
          if (!existing || (result.score ?? 0) > (existing.score ?? 0)) {
            docMap.set(docId, result);
          }
        }

        const uniqueResults = Array.from(docMap.values())
          .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
          .slice(0, displayLimit);

        const sources = uniqueResults.map(result => ({
          chunk_id: result.chunk_id,
          doc_id: result.doc_id,
          original_file_name: result.original_file_name,
          text: result.text,
          score: result.score,
          page_number: result.page_number,
          section_title: result.section_title,
          clause_number: result.clause_number,
          s3_url: result.s3_url,
          s3_key: result.s3_key
        }));

        retrievedDocIds = [...new Set(uniqueResults.map(r => r.doc_id))];
        
        const ragSearchOptions = {
          ...searchOptions,
          maxResults: displayLimit,
          displayLimit,
          llmLimit,
          tenantId,
          docId: docIdFilter,
          minScore: searchOptions.minScore ?? 0.6,
          searchType: effectiveSearchType,
          querySpec: updatedQuerySpec,
          conversationHistory,
          attachedDocuments: session.attachedDocuments || [],
          multiLoopResults
        };

        // Update state: Generating
        await updateProcessingState(processingId, 'generating', 'Generating response', 80);
        
        response = await aiService.chatWithSearch(
          refinedQuery, 
          ragSearchOptions, 
          undefined, 
          updatedQuerySpec
        );

        if (response.sources) {
          response.sources = sources;
        }
        
        response.multiLoopResults = multiLoopResults;
        effectiveSearchOptions = ragSearchOptions;
      }

      // Update memory with retrieved documents
      if (sessionId && response.sources && response.sources.length > 0) {
        logger.info('💾 Saving documents to memory');
        
        const savedDocIds = new Set<string>();
        
        for (const source of response.sources.slice(0, 10)) {
          const docId = source.doc_id;
          if (!docId || savedDocIds.has(docId)) continue;
          
          try {
            const summary = source.text.substring(0, 500) + (source.text.length > 500 ? '...' : '');
            const keyFacts = extractKeyFacts(source.text);
            
            await addDocumentToMemory(
              sessionId,
              docId,
              source.original_file_name || 'Unknown',
              summary,
              keyFacts,
              refinedQuery,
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
      
      logQueryTransformation({
        timestamp: new Date(),
        raw_query: message,
        conversation_context: conversationContext || {},
        query_spec: querySpec,
        retrieval_outcome: {
          results_count: (response.sources || []).length,
          top_score: response.sources?.[0]?.score,
          top_doc_ids: (response.sources || []).slice(0, 5).map((s: any) => s.doc_id).filter(Boolean) || [],
          top_doc_names: (response.sources || []).slice(0, 5).map((s: any) => s.original_file_name || 'Unknown') || [],
        },
      });
      
      const functionCalled = (response as any).functionCalled;
      const sources = (response as any).sources as any[] | undefined;
      const documentMatches = response.documentMatches as any[] | undefined;

      const hasValidResponse =
        typeof response.text === 'string' &&
        response.text.trim().length > 0 &&
        ((sources && sources.length > 0) ||
         (documentMatches && documentMatches.length > 0));

      const shouldHandleNoContext =
        !hasValidResponse &&
        searchMode !== 'document' &&
        (
          !sources || sources.length === 0 ||
          !response.text || response.text === '' ||
          response.model === 'none' ||
          (functionCalled && functionCalled.name === 'no_relevant_documents')
        );

      if (shouldHandleNoContext) {
        response = await handleNoContextScenario(
          message,
          functionCalled,
          tenantId,
          response
        );
      }
    } else {
      // Fallback to original RAG flow
      logger.info('Using fallback RAG flow');
      usedRAG = true;
      
      // Update state: Searching
      await updateProcessingState(processingId, 'searching', 'Searching relevant documents', 40);
      
      // Parallel: These operations are independent
      const [{ docIdFilter, updatedQuerySpec }, { llmLimit, displayLimit }] = await Promise.all([
        Promise.resolve(determineDocumentFilter(querySpec, searchMode, session)),
        Promise.resolve(calculateSearchLimits(searchOptions))
      ]);
      const effectiveSearchType = searchMode === 'document' 
        ? 'text'
        : (searchOptions.searchType || 'hybrid');
      
      const ragSearchOptions = {
        ...searchOptions,
        maxResults: displayLimit,
        displayLimit,
        llmLimit,
        tenantId,
        docId: docIdFilter,
        minScore: searchOptions.minScore ?? 0.7,
        searchType: effectiveSearchType,
        querySpec: updatedQuerySpec,
        conversationHistory,
        attachedDocuments: session.attachedDocuments || [],
      };

      // Update state: Generating
      await updateProcessingState(processingId, 'generating', 'Generating response', 80);
      
      response = await aiService.chatWithSearch(refinedQuery, ragSearchOptions, undefined, updatedQuerySpec);
      effectiveSearchOptions = ragSearchOptions;
      
      if (response.sources) {
        retrievedDocIds = [...new Set(response.sources.map((s: any) => s.doc_id).filter(Boolean))] as string[];
      }
    }

    // Update query history in memory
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

    // Update state: Finalizing
    await updateProcessingState(processingId, 'generating', 'Finalizing response', 90);

    // Save messages to database with comprehensive sanitization
    const sanitizedSearchOptions = sanitizeSearchOptions(effectiveSearchOptions);
    const sanitizedActiveDocuments = sanitizeActiveDocuments(session.attachedDocuments);
    const sanitizedSources = sanitizeSources(response.sources);
    const sanitizedDocumentMatches = sanitizeDocumentMatchesHelper(response.documentMatches);
    const sanitizedUsage = sanitizeUsage(response.usage);
    const sanitizedLlmContextChunkIds = Array.isArray(response.llmContextChunkIds)
      ? response.llmContextChunkIds.filter((id: any) => id !== null && id !== undefined).map((id: any) => String(id))
      : undefined;

    const userMessage = messageRepo.create({
      session,
      user: { id: userId } as any,
      type: 'user',
      content: message,
      metadata: { searchOptions: sanitizedSearchOptions },
      activeDocuments: sanitizedActiveDocuments
    });
    await messageRepo.save(userMessage);

    const aiMessage = messageRepo.create({
      session,
      user: { id: userId } as any,
      type: 'assistant',
      content: response.text,
      sources: sanitizedSources,
      metadata: {
        model: response.model,
        usage: sanitizedUsage,
        searchOptions: sanitizedSearchOptions,
        documentMatches: sanitizeDocumentMatchesHelper(response.documentMatches),
        llmContextChunkIds: sanitizedLlmContextChunkIds
      },
      activeDocuments: sanitizedActiveDocuments
    });
    await messageRepo.save(aiMessage);

    // Update session
    session.messageCount += 2;
    session.lastMessageAt = new Date();
    await sessionRepo.save(session);

    // Complete processing state
    await completeProcessingState(processingId, {
      text: response.text,
      model: response.model,
      usage: response.usage,
      sources: response.sources,
      documentMatches: response.documentMatches,
      llmContextChunkIds: response.llmContextChunkIds,
      similarFiles: response.similarFiles,
      processingInfo: response.processingInfo,
      multiLoopResults: response.multiLoopResults,
    });

    logger.info(`✅ Completed processing message: ${processingId}`);
  } catch (error: any) {
    logger.error(`❌ Error processing message ${processingId}:`, error);
    await failProcessingState(processingId, error);
    throw error;
  }
}

// Note: sanitizeDocumentMatches is now imported from aiChatControllerHelper
// The local function has been removed to use the comprehensive sanitization

