import { Request, Response } from 'express';
import aiService from '../services/aiService';
import { transformQuery, logQueryTransformation } from '../services/queryTransformationService';
import { createAndProcessQuery } from '../services/queryProcessorService';
import { validateAndFixIndexMapping } from '../services/searchService';
import { ConversationContext } from '../types/queryTransformation';
import { AppDataSource } from '../Database/config/database';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { QueryProcessingState } from '../Database/models/QueryProcessingState';
import { routeQuery } from '../services/queryRouterService';
import { performMultiLoopSearch } from '../services/multiLoopRagService';
import { 
  getRelevantMemory, 
  addDocumentToMemory, 
  addToQueryHistory,
  getDocumentsFromMemory 
} from '../services/memoryService';
import logger from '../utils/logger';

/**
 * Determine if document context from OpenSearch is needed for memory-based responses
 * Returns true for filter queries, analysis queries, or when specific details are needed
 */
async function shouldUseDocumentContext(
  query: string,
  memoryDocuments: Array<{ docId: string; docName: string; summary: string; keyFacts: string[] }>,
  filterInstructions?: string
): Promise<boolean> {
  // Always use document context for filter queries
  if (filterInstructions) {
    logger.info('📚 Filter instructions detected - document context needed');
    return true;
  }

  // Check for filter/analysis keywords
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

  // If query asks for specific information that might need document details
  const detailKeywords = ['page', 'section', 'clause', 'paragraph', 'quote', 'exact', 'precise'];
  const hasDetailKeyword = detailKeywords.some(keyword => queryLower.includes(keyword));
  
  if (hasDetailKeyword) {
    logger.info('📚 Detail keyword detected - document context needed');
    return true;
  }

  // Default: use document context for better responses
  // This ensures documents are always attached for memory-based responses
  logger.info('📚 Using document context by default for memory responses');
  return true;
}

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
 * Handles the main chat endpoint with query transformation, search, and response generation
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

    const { message, searchOptions = {}, sessionId, searchMode = 'all' } = req.body;
    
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

    // Get or create session
    const session = await getOrCreateSession(userId, sessionId, message);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found or could not be created' });
    }

    logger.debug('Starting smart chat flow...');
    
    // Retrieve conversation context for query transformation
    const { conversationContext, conversationHistory } = await getConversationContext(sessionId, session);

    // Step 1: Query Router - Determine processing path
    const routingDecision = await routeQuery(message, sessionId, conversationHistory);
    logger.info('🔀 Routing decision:', {
      needsRAG: routingDecision.needsExternalRAG,
      needsWeb: routingDecision.needsWebSearch,
      useMemory: routingDecision.useMemory,
      confidence: routingDecision.confidence,
      reasoning: routingDecision.reasoning
    });

    // Transform query using Query Transformation Layer
    const querySpec = await transformQuery(message, conversationContext);
    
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

    logger.debug('QuerySpec generated:', {
      intent: querySpec.intent,
      confidence: querySpec.confidence,
      hasParties: (querySpec.parties?.length || 0) > 0,
      hasJurisdictions: (querySpec.jurisdictions?.length || 0) > 0,
      hasTopics: (querySpec.topics?.length || 0) > 0,
      hasDocRefs: (querySpec.doc_refs?.length || 0) > 0,
      routingDecision: querySpec.routing_decision,
      refinedQuery: querySpec.query_text.substring(0, 100) + '...',
    });

    // Use refined query text from QuerySpec
    const refinedQuery = querySpec.query_text || message;
    
    let response;
    let effectiveSearchOptions = searchOptions;
    let usedRAG = false;
    let retrievedDocIds: string[] = [];
    
    if (searchMode === 'web') {
      // Simple GPT search without OpenSearch
      logger.info('Using simple GPT search (web mode)');
      response = await aiService.simpleChat(message, {
        tenantId: req.user?.tenantId,
        model: 'gpt-5-chat-latest',
        reasoning: { effort: 'minimal' },
        text: { verbosity: 'medium' },
        ...searchOptions
      });
    } else if (routingDecision.needsWebSearch) {
      // Web search with memory context
      logger.info('Using web search with memory context');
      const memoryContext = sessionId ? await getRelevantMemory(sessionId, message) : null;
      response = await aiService.simpleChat(message, {
        tenantId: req.user?.tenantId,
        model: 'gpt-5-chat-latest',
        ...searchOptions
      });
    } else if (routingDecision.useMemory && !routingDecision.needsExternalRAG) {
      // Answer from memory - but check if document context is needed
      logger.info('Answering from memory');
      const memoryContext = sessionId ? await getRelevantMemory(sessionId, message) : null;
      
      if (memoryContext && memoryContext.documents.length > 0) {
        // Get documents from memory
        const memoryDocs = routingDecision.memoryReferences && routingDecision.memoryReferences.length > 0
          ? await getDocumentsFromMemory(sessionId, routingDecision.memoryReferences)
          : memoryContext.documents;

        // Decision layer: Check if document context is needed
        // For filter queries, analysis queries, or when specific document details are needed,
        // we should search OpenSearch to get better context
        const needsDocumentContext = await shouldUseDocumentContext(
          message,
          memoryDocs,
          routingDecision.filterInstructions
        );

        let ragContext: any = null;
        let searchResults: any[] = [];
        
        if (needsDocumentContext) {
          logger.info('📚 Document context needed - searching OpenSearch with memory document IDs');
          
          // Get document IDs from memory
          const docIds = memoryDocs.map(doc => doc.docId);
          
          // Search OpenSearch with these document IDs and the query
          try {
            const { searchChunksHybrid } = await import('../services/searchService');
            
            // Generate embedding for the query
            const queryVector = await aiService.embed(message);
            const vector = Array.isArray(queryVector) ? queryVector[0].vector : queryVector.vector;
            
            // Search with document IDs filter
            searchResults = await searchChunksHybrid(
              vector,
              message,
              {
                size: 20, // Get relevant chunks
                tenantId: req.user?.tenantId,
                querySpec: {
                  ...querySpec,
                  doc_refs: docIds // Filter by memory document IDs
                }
              }
            );
            
            logger.info(`✅ Found ${searchResults.length} relevant chunks from memory documents`);
            
            // Build RAG context from search results
            if (searchResults.length > 0) {
              ragContext = {
                chunks: searchResults,
                documents: memoryDocs
              };
            }
          } catch (searchError) {
            logger.warn('⚠️ Failed to search OpenSearch for document context:', searchError);
            // Continue with memory-only context
          }
        }

        // Build context from memory (and RAG if available)
        let memoryContextText = memoryDocs.map(doc => 
          `Document: ${doc.docName} (${doc.docId})\nSummary: ${doc.summary}\nKey Facts: ${doc.keyFacts.join(', ')}`
        ).join('\n\n');

        // Add RAG context if available
        if (ragContext && ragContext.chunks.length > 0) {
          const ragText = ragContext.chunks.map((chunk: any, idx: number) => 
            `[Document: ${chunk.original_file_name || chunk.doc_id}, Page ${chunk.page_number || 'N/A'}]\n${chunk.text?.substring(0, 500) || ''}`
          ).join('\n\n---\n\n');
          
          memoryContextText = `${memoryContextText}\n\n## Detailed Document Content:\n${ragText}`;
        }

        // Generate response using memory context (with RAG if available)
        response = await aiService.chatWithMemory(
          message,
          memoryContextText,
          conversationHistory,
          {
            tenantId: req.user?.tenantId,
            querySpec: {
              ...querySpec,
              doc_refs: memoryDocs.map(doc => doc.docId)
            },
            filterInstructions: routingDecision.filterInstructions,
            memoryDocuments: memoryDocs, // Pass memory documents to build sources
            ragContext: ragContext // Pass RAG context to build better sources
          }
        );
        
        retrievedDocIds = memoryDocs.map(doc => doc.docId);
      } else {
        // No memory available, ask for clarification
        response = {
          text: "I don't have enough context from our previous conversation to answer this question. Could you provide more details or ask me to search for new documents?",
          model: 'none',
          sources: [],
          documentMatches: [],
          llmContextChunkIds: []
        };
      }
    } else if (routingDecision.needsExternalRAG) {
      // Multi-Loop RAG Search
      logger.info('Performing multi-loop RAG search');
      usedRAG = true;
      
      // Determine if we should search in specific documents
      const { docIdFilter, updatedQuerySpec } = determineDocumentFilter(
        querySpec,
        searchMode,
        session
      );

      const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);

      // For "document" mode, use text-only search (no KNN/vector search) to avoid KNN errors
      // For "all" mode, use hybrid search (vector + text)
      const effectiveSearchType = searchMode === 'document' 
        ? 'text'  // Text-only search for document mode (no KNN)
        : (searchOptions.searchType || 'hybrid');  // Hybrid search for all mode
      
      // Perform multi-loop search
      const multiLoopResults = await performMultiLoopSearch(refinedQuery, {
        tenantId: req.user?.tenantId,
        docId: docIdFilter,
        maxResults: displayLimit,
        minScore: searchOptions.minScore ?? 0.6,
        searchType: effectiveSearchType,
        querySpec: updatedQuerySpec,
        exactMatchThreshold: 0.85,
        relatedMatchThreshold: 0.70,
        similarMatchThreshold: 0.60
      });

      logger.info('Multi-loop search results:', {
        exact: multiLoopResults.exactMatches.length,
        related: multiLoopResults.relatedMatches.length,
        similar: multiLoopResults.similarDocuments.length,
        total: multiLoopResults.totalCount
      });

      // Combine all results for processing (prioritize exact matches, then related, then similar)
      const allResults = [
        ...multiLoopResults.exactMatches,
        ...multiLoopResults.relatedMatches,
        ...multiLoopResults.similarDocuments
      ];

      // Deduplicate by doc_id - keep best chunk per document
      const docMap = new Map<string, typeof allResults[0]>();
      for (const result of allResults) {
        const docId = result.doc_id;
        if (!docId) continue;
        
        const existing = docMap.get(docId);
        if (!existing || (result.score ?? 0) > (existing.score ?? 0)) {
          // Keep the chunk with highest score for each document
          docMap.set(docId, result);
        }
      }

      // Convert to sources format - one source per document (best chunk)
      const uniqueResults = Array.from(docMap.values())
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0)) // Sort by score descending
        .slice(0, displayLimit); // Limit to displayLimit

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
      
      logger.info('📊 Deduplicated results:', {
        beforeDedup: allResults.length,
        afterDedup: uniqueResults.length,
        uniqueDocuments: retrievedDocIds.length
      });

      // Generate response with multi-loop results
      const ragSearchOptions = {
        ...searchOptions,
        maxResults: displayLimit,
        displayLimit,
        llmLimit,
        tenantId: req.user?.tenantId,
        docId: docIdFilter,
        minScore: searchOptions.minScore ?? 0.6,
        searchType: effectiveSearchType,
        querySpec: updatedQuerySpec,
        conversationHistory,
        attachedDocuments: session.attachedDocuments || [],
        multiLoopResults // Pass multi-loop results
      };

      response = await aiService.chatWithSearch(
        refinedQuery, 
        ragSearchOptions, 
        undefined, 
        updatedQuerySpec
      );

      // Override sources with multi-loop organized results
      if (response.sources) {
        response.sources = sources;
      }
      
      // Rebuild documentMatches from deduplicated multi-loop results (not from old search)
      const documentMatchesMap = new Map<string, {
        doc_id?: string;
        original_file_name?: string;
        s3_url?: string;
        s3_key?: string;
        bestScore: number;
        totalMatches: number;
        pageNumbers: number[];
        topSnippets: Array<{
          chunk_id: string;
          text: string;
          score?: number;
          page_number?: number;
          section_title?: string;
          clause_number?: string;
        }>;
      }>();

      // Build documentMatches from unique results (one per document)
      for (const result of uniqueResults) {
        const docId = result.doc_id;
        if (!docId) continue;

        const entry = documentMatchesMap.get(docId) ?? {
          doc_id: docId,
          original_file_name: result.original_file_name,
          s3_url: result.s3_url,
          s3_key: result.s3_key,
          bestScore: result.score ?? 0,
          totalMatches: 0,
          pageNumbers: [],
          topSnippets: []
        };

        entry.totalMatches += 1;
        if ((result.score ?? 0) > entry.bestScore) {
          entry.bestScore = result.score ?? 0;
        }
        if (result.page_number && !entry.pageNumbers.includes(result.page_number)) {
          entry.pageNumbers.push(result.page_number);
        }
        if (entry.topSnippets.length < 3) {
          entry.topSnippets.push({
            chunk_id: result.chunk_id,
            text: result.text.substring(0, 500),
            score: result.score,
            page_number: result.page_number,
            section_title: result.section_title,
            clause_number: result.clause_number
          });
        }

        documentMatchesMap.set(docId, entry);
      }

      // Update response with deduplicated documentMatches
      response.documentMatches = Array.from(documentMatchesMap.values())
        .map(entry => ({
          doc_id: entry.doc_id,
          original_file_name: entry.original_file_name,
          s3_url: entry.s3_url,
          s3_key: entry.s3_key,
          bestScore: entry.bestScore,
          totalMatches: entry.totalMatches,
          pageNumbers: entry.pageNumbers.sort((a, b) => a - b),
          topSnippets: entry.topSnippets
        }))
        .sort((a, b) => b.bestScore - a.bestScore);

      response.multiLoopResults = multiLoopResults; // Add multi-loop categorization
      effectiveSearchOptions = ragSearchOptions;
      
      logger.info('📊 Final response stats:', {
        uniqueDocuments: response.documentMatches.length,
        uniqueSources: sources.length,
        exactMatches: multiLoopResults.exactMatches.length,
        relatedMatches: multiLoopResults.relatedMatches.length,
        similarDocuments: multiLoopResults.similarDocuments.length
      });

      // Update memory with retrieved documents
      if (sessionId && allResults.length > 0) {
        for (const result of allResults.slice(0, 10)) { // Store top 10
          const docId = result.doc_id;
          if (!retrievedDocIds.includes(docId)) continue; // Avoid duplicates
          
          try {
            // Generate summary for document (simplified - could use LLM)
            const summary = result.text.substring(0, 500) + (result.text.length > 500 ? '...' : '');
            const keyFacts = extractKeyFacts(result.text);
            
            await addDocumentToMemory(
              sessionId,
              docId,
              result.original_file_name || 'Unknown',
              summary,
              keyFacts,
              refinedQuery,
              {
                score: result.score,
                page_number: result.page_number,
                section_title: result.section_title
              }
            );
          } catch (error) {
            logger.warn('Failed to add document to memory:', error);
          }
        }
      }
      
      // Log query transformation with retrieval outcome
      const topDocIds = sources.slice(0, 5).map(s => s.doc_id) || [];
      const topDocNames = sources.slice(0, 5).map(s => s.original_file_name || 'Unknown') || [];
      
      logQueryTransformation({
        timestamp: new Date(),
        raw_query: message,
        conversation_context: conversationContext || {},
        query_spec: updatedQuerySpec,
        retrieval_outcome: {
          results_count: sources.length,
          top_score: sources[0]?.score,
          top_doc_ids: topDocIds,
          top_doc_names: topDocNames,
        },
      });
      
      // Handle no context scenario for non-document modes
      const functionCalled = (response as any).functionCalled;
      const shouldHandleNoContext = searchMode !== 'document' && 
                                    (!response.sources || response.sources.length === 0 || 
                                    response.text === '' || response.model === 'none' ||
                                    (functionCalled && functionCalled.name === 'no_relevant_documents'));
      
      if (shouldHandleNoContext) {
        response = await handleNoContextScenario(
          message,
          functionCalled,
          req.user?.tenantId,
          response
        );
      }
    } else {
      // Fallback to original RAG flow
      logger.info('Using fallback RAG flow');
      usedRAG = true;
      
      const { docIdFilter, updatedQuerySpec } = determineDocumentFilter(
        querySpec,
        searchMode,
        session
      );

      const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);
      const effectiveSearchType = searchMode === 'document' 
        ? 'text'
        : (searchOptions.searchType || 'hybrid');
      
      const ragSearchOptions = {
        ...searchOptions,
        maxResults: displayLimit,
        displayLimit,
        llmLimit,
        tenantId: req.user?.tenantId,
        docId: docIdFilter,
        minScore: searchOptions.minScore ?? 0.7,
        searchType: effectiveSearchType,
        querySpec: updatedQuerySpec,
        conversationHistory,
        attachedDocuments: session.attachedDocuments || [],
      };

      response = await aiService.chatWithSearch(refinedQuery, ragSearchOptions, undefined, updatedQuerySpec);
      effectiveSearchOptions = ragSearchOptions;
      
      if (response.sources) {
        retrievedDocIds = [...new Set(response.sources.map(s => s.doc_id))];
      }
    }

    // Update query history in memory
    if (sessionId) {
      try {
        await addToQueryHistory(
          sessionId,
          message,
          response.text,
          usedRAG,
          retrievedDocIds
        );
      } catch (error) {
        logger.warn('Failed to update query history:', error);
      }
    }

    // Save messages to database
    const messageRepo = AppDataSource.getRepository(ChatMessage);
    const sessionRepo = AppDataSource.getRepository(ChatSession);

    // Save user message
    const userMessage = messageRepo.create({
      session,
      user: { id: userId } as any,
      type: 'user',
      content: message,
      metadata: { searchOptions: effectiveSearchOptions },
      activeDocuments: session.attachedDocuments || []
    });
    await messageRepo.save(userMessage);

    // Save AI response
    const aiMessage = messageRepo.create({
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
    await messageRepo.save(aiMessage);

    // Update session
    session.messageCount += 2;
    session.lastMessageAt = new Date();
    await sessionRepo.save(session);

    logger.info('Chat response ready, sending to client...');
    logger.debug('Response sources debug:', {
      hasSources: !!response.sources,
      sourcesLength: response.sources?.length || 0,
      sourcesType: typeof response.sources,
      sampleSource: response.sources?.[0] ? {
        chunk_id: response.sources[0].chunk_id,
        s3_url: response.sources[0].s3_url,
        s3_key: response.sources[0].s3_key,
        original_file_name: response.sources[0].original_file_name
      } : null
    });
    
    const apiResponse = {
      success: true,
      message: 'Message processed successfully',
      data: {
        response: response.text,
        model: response.model,
        usage: response.usage,
        sources: response.sources,
        documentMatches: response.documentMatches,
        llmContextChunkIds: response.llmContextChunkIds,
        similarFiles: response.similarFiles,
        processingInfo: response.processingInfo,
        multiLoopResults: response.multiLoopResults, // Include multi-loop categorization
        sessionId: session.id,
        routingDecision: querySpec.routing_decision // Include routing decision for debugging
      }
    };

    logger.debug('Sending response:', {
      success: apiResponse.success,
      message: apiResponse.message,
      responseLength: response.text.length,
      model: response.model,
      hasUsage: !!response.usage,
      hasSources: !!apiResponse.data.sources,
      sourcesLength: apiResponse.data.sources?.length || 0,
      responsePreview: response.text.substring(0, 100) + '...'
    });

    return res.json(apiResponse);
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
 * Get or create a chat session
 */
async function getOrCreateSession(
  userId: string,
  sessionId: string | undefined,
  message: string
): Promise<ChatSession | null> {
  const sessionRepo = AppDataSource.getRepository(ChatSession);
  const userRepo = AppDataSource.getRepository('User');

  if (sessionId) {
    // Use existing session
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
    // Create new session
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
    // Fetch recent messages (last 30 for better context)
    const recentMessages = await messageRepo.find({
      where: { session: { id: sessionId } },
      order: { createdAt: 'ASC' }, // Get chronological order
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
  querySpec: any,
  searchMode: string,
  session: ChatSession
): { docIdFilter: string | undefined; updatedQuerySpec: any } {
  let docIdFilter: string | undefined;
  const updatedQuerySpec = { ...querySpec };
  
  if (querySpec.doc_refs && querySpec.doc_refs.length > 0) {
    // Use first doc_ref from QuerySpec (searchService will handle multiple doc_refs via QuerySpec)
    docIdFilter = querySpec.doc_refs[0];
        logger.debug(`Using doc_ref from QuerySpec:`, {
      docId: docIdFilter,
      totalDocRefs: querySpec.doc_refs.length,
    });
  } else if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
    // For document mode, use all attached documents
    // Pass all docIds via QuerySpec so searchService can use terms query for multiple docs
    if (session.attachedDocuments.length === 1) {
      docIdFilter = session.attachedDocuments[0].docId;
          logger.debug(`Searching within attached document:`, {
        docName: session.attachedDocuments[0].docName,
        docId: docIdFilter
      });
    } else {
      // Multiple documents - use first as docIdFilter, but add all to QuerySpec
      docIdFilter = session.attachedDocuments[0].docId;
      // Add all attached document IDs to QuerySpec doc_refs for multi-document search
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
    : 5;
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
 * Handle no context scenario by searching S3 for similar files
 */
async function handleNoContextScenario(
  message: string,
  functionCalled: any,
  tenantId: string | undefined,
  response: any
): Promise<any> {
      logger.warn('No RAG context found, searching S3 for similar files...');
  
  // Extract filename-like keywords from query
  const extractFilenameKeywords = (query: string): string[] => {
    // Remove common question words and stop words
    const stopWords = new Set(['what', 'where', 'when', 'who', 'why', 'how', 'is', 'are', 'was', 'were', 'the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'about', 'this', 'that', 'these', 'those']);
    
    // Extract words that could be part of a filename
    const words = query
      .toLowerCase()
      .replace(/[^\w\s-]/g, ' ') // Remove punctuation except hyphens
      .split(/\s+/)
      .filter(word => word.length > 2 && !stopWords.has(word));
    
    // Prioritize capitalized words and longer words (likely to be names/titles)
    const capitalizedWords = query
      .split(/\s+/)
      .filter(word => /^[A-Z]/.test(word) && word.length > 2)
      .map(word => word.toLowerCase().replace(/[^\w-]/g, ''));
    
    // Combine and deduplicate
    const keywords = [...new Set([...capitalizedWords, ...words])];
    
    // Return top 3 most relevant keywords (longest first)
    return keywords
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
  };
  
  // Use query from function call if available, otherwise extract from message
  const queryToSearch = functionCalled?.arguments?.query || message;
  const filenameKeywords = extractFilenameKeywords(queryToSearch);
        logger.debug(`Extracted filename keywords: ${filenameKeywords.join(', ')}`);
  
  if (functionCalled) {
          logger.debug(`Function called: ${functionCalled.name}, reason: ${functionCalled.arguments?.reason}`);
  }
  
  let similarFiles: any[] = [];
  let pendingCount = 0;
  let processingCount = 0;
  
  try {
    // Search S3 for similar files - try each keyword until we find results
    if (filenameKeywords.length > 0) {
      const { searchFiles } = await import('../services/fileBrowserService');
      
      // Try each keyword until we find results
      for (const keyword of filenameKeywords) {
        const searchResults = await searchFiles(keyword, {}, 10, tenantId);
        if (searchResults.results.length > 0) {
          similarFiles = searchResults.results.map(file => ({
            name: file.name,
            objectKey: file.objectKey,
            folderPath: file.folderPath,
            size: file.size,
            lastModified: file.lastModified,
            contentType: file.contentType
          }));
                logger.info(`Found ${similarFiles.length} similar files in S3 using keyword: "${keyword}"`);
          break; // Stop after finding results
        }
      }
      
      if (similarFiles.length === 0) {
              logger.debug(`No similar files found in S3 for any keywords: ${filenameKeywords.join(', ')}`);
      }
    }
    
    // Get pending/processing document counts
    const { DocumentProcessingJob, ProcessingStatus } = await import('../Database/models/DocumentProcessingJob');
    const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
    
    pendingCount = await jobRepo.count({ 
      where: { 
        status: ProcessingStatus.PENDING,
        tenantId: tenantId || undefined
      } 
    });
    
    processingCount = await jobRepo.count({ 
      where: { 
        status: ProcessingStatus.PROCESSING,
        tenantId: tenantId || undefined
      } 
    });
    
          logger.debug(`Pending: ${pendingCount}, Processing: ${processingCount}`);
        } catch (error: any) {
          logger.error('Error searching S3 or getting processing counts:', error);
        }
  
  // Modify response to include processing message and similar files
  const totalRemaining = pendingCount + processingCount;
  let processingMessage = 'Note: This document is in the processing state. Once the document is finished processing, I can answer questions related to it.';
  
  if (totalRemaining > 0) {
    processingMessage += ` To see the number of documents remaining, please visit the upload section.`;
  }
  
  // Build similar files message
  let similarFilesMessage = '';
  if (similarFiles.length > 0) {
    similarFilesMessage = `\n\nI found ${similarFiles.length} similar file${similarFiles.length > 1 ? 's' : ''} in your storage:\n`;
    similarFiles.slice(0, 5).forEach((file, index) => {
      similarFilesMessage += `${index + 1}. ${file.name}\n`;
    });
    if (similarFiles.length > 5) {
      similarFilesMessage += `... and ${similarFiles.length - 5} more file${similarFiles.length - 5 > 1 ? 's' : ''}\n`;
    }
  }
  
  // Override the response text
  response.text = `${processingMessage}${similarFilesMessage}`;
  
  // Clear sources and documentMatches since we have no matching documents
  response.sources = [];
  response.documentMatches = [];
  response.llmContextChunkIds = [];
  
  // Add similar files to response metadata
  response.similarFiles = similarFiles;
  response.processingInfo = {
    pendingCount,
    processingCount,
    totalRemaining
  };

  return response;
}

/**
 * Extract key facts from text (simplified - could be enhanced with LLM)
 */
function extractKeyFacts(text: string): string[] {
  // Simple extraction - look for sentences with important keywords
  const sentences = text.split(/[.!?]+/).filter(s => s.trim().length > 20);
  const keyFacts: string[] = [];
  
  // Look for sentences with legal keywords
  const legalKeywords = ['court', 'order', 'judgment', 'case', 'party', 'plaintiff', 'defendant', 'contract', 'agreement', 'clause'];
  
  for (const sentence of sentences.slice(0, 5)) {
    const lowerSentence = sentence.toLowerCase();
    if (legalKeywords.some(keyword => lowerSentence.includes(keyword))) {
      keyFacts.push(sentence.trim().substring(0, 200));
      if (keyFacts.length >= 5) break;
    }
  }
  
  // If no key facts found, use first few sentences
  if (keyFacts.length === 0 && sentences.length > 0) {
    keyFacts.push(...sentences.slice(0, 3).map(s => s.trim().substring(0, 200)));
  }
  
  return keyFacts;
}

/**
 * Sanitize sources to remove null bytes and other problematic characters for PostgreSQL JSONB
 */
function sanitizeSources(sources: any[] | undefined): any[] | undefined {
  if (!sources) return sources;
  return sources.map(source => ({
    ...source,
    text: source.text
      ? source.text.replace(/\u0000/g, '') // Remove null bytes
        .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '') // Remove other control characters
        .trim()
      : ''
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
      text: snippet.text
        ? snippet.text.replace(/\u0000/g, '')
          .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
          .trim()
        : ''
    }))
  }));
}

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

    // Use RAG with search for context
    const stream = await aiService.streamWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: searchOptions.maxResults || 5,
      minScore: searchOptions.minScore || 0.7,
      searchType: searchOptions.searchType || 'hybrid',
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

    // Determine docId filter
    let docIdFilter: string | undefined;
    if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
      docIdFilter = session.attachedDocuments[0].docId;
    }

    const { llmLimit, displayLimit } = calculateSearchLimits(searchOptions);

    // For "document" mode, use text-only search (no KNN/vector search) to avoid KNN errors
    // For "all" mode, use hybrid search (vector + text)
    const effectiveSearchType = searchMode === 'document' 
      ? 'text'  // Text-only search for document mode (no KNN)
      : (searchOptions.searchType || 'hybrid');  // Hybrid search for all mode
    
    const effectiveSearchOptions = {
      ...searchOptions,
      maxResults: displayLimit,
      displayLimit,
      llmLimit,
      tenantId: req.user?.tenantId,
      docId: docIdFilter,
      minScore: searchOptions.minScore ?? 0.7,
      searchType: effectiveSearchType,
      conversationHistory, // Pass conversation history for context
    };

    // Create processing state and start async processing
    const processing = await createAndProcessQuery(
      userId,
      message,
      conversationContext,
      effectiveSearchOptions,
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

    // Simple chat without search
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
    
    const response = await aiService.chatWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: 3,
      minScore: 0.7,
      searchType: 'hybrid'
    });
    
    logger.debug('AI service response:', {
      hasSources: !!response.sources,
      sourcesLength: response.sources?.length || 0,
      sampleSource: response.sources?.[0] ? {
        chunk_id: response.sources[0].chunk_id,
        s3_url: response.sources[0].s3_url,
        s3_key: response.sources[0].s3_key,
        original_file_name: response.sources[0].original_file_name
      } : null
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
 */
export const getProcessingStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { processingId } = req.params;
    const userId = req.user?.userId || req.user?.id;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const processingRepo = AppDataSource.getRepository(QueryProcessingState);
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

