/**
 * Query Processor Service
 * 
 * Handles asynchronous processing of queries through the pipeline:
 * Query Transformation → Hybrid Search → Re-ranking → Final LLM
 */

import { AppDataSource } from '../Database/config/database';
import { QueryProcessingState, ProcessingStatus } from '../Database/models/QueryProcessingState';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { transformQuery, logQueryTransformation } from './queryTransformationService';
import { ConversationContext } from '../types/queryTransformation';
import aiService from './aiService';
import logger from '../utils/logger';

/**
 * Process a query asynchronously
 */
export async function processQueryAsync(
  processingId: string
): Promise<void> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  const sessionRepo = AppDataSource.getRepository(ChatSession);
  const messageRepo = AppDataSource.getRepository(ChatMessage);

  const startTime = Date.now();
  let transformationTime = 0;
  let searchTime = 0;
  let generationTime = 0;

  try {
    // Load processing state
    const processing = await processingRepo.findOne({
      where: { id: processingId },
      relations: ['user', 'session'],
    });

    if (!processing) {
      throw new Error(`Processing state not found: ${processingId}`);
    }

    // Update status to analyzing (query transformation phase)
    processing.status = 'analyzing';
    processing.startedAt = new Date();
    await processingRepo.save(processing);

    logger.info('🔄 Starting async query processing:', {
      processingId,
      rawQuery: processing.rawQuery.substring(0, 100) + '...',
    });

    // Retrieve conversation history from session if available
    let conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }> = [];
    if (processing.session) {
      const sessionMessages = await messageRepo.find({
        where: { session: { id: processing.session.id } },
        order: { createdAt: 'ASC' },
        take: 30,
      });
      conversationHistory = sessionMessages.map((msg) => ({
        type: msg.type,
        content: msg.content,
      }));
    }

    // Step 1: Query Transformation
    const transformStart = Date.now();
    const querySpec = await transformQuery(
      processing.rawQuery,
      processing.conversationContext as ConversationContext,
      true // Use LLM
    );
    transformationTime = Date.now() - transformStart;

    // Update with QuerySpec
    processing.querySpec = querySpec as any;
    processing.status = 'searching';
    await processingRepo.save(processing);

    logger.info('✅ Query transformation complete:', {
      processingId,
      intent: querySpec.intent,
      confidence: querySpec.confidence,
    });

    // Step 2: Hybrid Search
    const searchStart = Date.now();
    // Use query_text which contains the original user text
    const refinedQuery = querySpec.query_text || processing.rawQuery;
    
    // Determine docId filter
    let docIdFilter: string | undefined;
    if (querySpec.doc_refs && querySpec.doc_refs.length > 0) {
      docIdFilter = querySpec.doc_refs[0];
    } else if (processing.conversationContext?.attachedDocuments && processing.conversationContext.attachedDocuments.length > 0) {
      docIdFilter = processing.conversationContext.attachedDocuments[0].docId;
    }

    const searchOptions = {
      ...processing.searchOptions,
      tenantId: processing.searchOptions?.tenantId,
      docId: docIdFilter,
      maxResults: processing.searchOptions?.maxResults || 20,
      minScore: processing.searchOptions?.minScore || 0.7,
      searchType: (processing.searchOptions?.searchType || 'hybrid') as 'vector' | 'text' | 'hybrid',
      querySpec,
      conversationHistory, // Pass conversation history for context
    };

    // Perform search and generate response
    let response;
    try {
      response = await aiService.chatWithSearch(
        refinedQuery,
        searchOptions,
        undefined,
        querySpec
      );
      searchTime = Date.now() - searchStart;
    } catch (searchError: any) {
      logger.error('❌ Search failed in async processor:', {
        processingId,
        error: searchError.message,
        searchError: searchError,
      });
      
      // Update status to indicate search failure but continue
      processing.status = 'generating';
      processing.metadata = {
        ...processing.metadata,
        searchError: searchError.message,
        searchFailed: true,
      } as any;
      await processingRepo.save(processing);
      
      // Fallback: Generate response without search context
      logger.info('🔄 Falling back to LLM without search context...');
      const fallbackResponse = await aiService.chat([
        { 
          role: 'system', 
          content: `You are a helpful legal assistant. Answer questions based on your general knowledge and legal expertise.

IMPORTANT: Never use negative phrases in your responses. Do NOT say:
- "no context found"
- "not found"
- "unable to find"
- "cannot find"
- "no documents found"
- "no relevant information"
- "I don't have access to"
- "I cannot locate"

Instead, provide helpful, constructive responses based on your knowledge.` 
        },
        { 
          role: 'user', 
          content: refinedQuery
        }
      ]);
      
      response = {
        ...fallbackResponse,
        sources: [],
        documentMatches: [],
        llmContextChunkIds: [],
      };
      searchTime = Date.now() - searchStart;
    }

    // Step 3: Generate final response (already done in chatWithSearch)
    const generationStart = Date.now();
    // Response is already generated in chatWithSearch
    generationTime = Date.now() - generationStart;

    // Update with response
    processing.status = 'completed';
    processing.completedAt = new Date();
    processing.response = {
      text: response.text,
      model: response.model,
      usage: response.usage,
      sources: response.sources,
      documentMatches: response.documentMatches,
      llmContextChunkIds: response.llmContextChunkIds,
    } as any;

    const totalTime = Date.now() - startTime;
    processing.metadata = {
      processingTime: totalTime,
      transformationTime,
      searchTime,
      generationTime,
      totalTokens: response.usage?.totalTokens,
    } as any;

    await processingRepo.save(processing);

    // Save messages to chat session if session exists
    if (processing.session) {
      const userMessage = messageRepo.create({
        session: processing.session as any,
        user: processing.user as any,
        type: 'user',
        content: processing.rawQuery,
        metadata: { searchOptions, querySpec } as any,
        activeDocuments: processing.conversationContext?.attachedDocuments || [],
      });
      await messageRepo.save(userMessage);

      // Sanitize sources to remove null bytes and other problematic characters for PostgreSQL JSONB
      const sanitizeSources = (sources: any[] | undefined): any[] | undefined => {
        if (!sources) return sources;
        return sources.map(source => ({
          ...source,
          text: source.text
            ? source.text.replace(/\u0000/g, '') // Remove null bytes
              .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '') // Remove other control characters
              .trim()
            : ''
        }));
      };

      const sanitizeDocumentMatches = (matches: any[] | undefined): any[] | undefined => {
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
      };

      const aiMessage = messageRepo.create({
        session: processing.session as any,
        user: processing.user as any,
        type: 'assistant',
        content: response.text,
        sources: sanitizeSources(response.sources),
        metadata: {
          model: response.model,
          usage: response.usage,
          searchOptions,
          documentMatches: sanitizeDocumentMatches(response.documentMatches),
          llmContextChunkIds: response.llmContextChunkIds,
          querySpec,
        } as any,
        activeDocuments: processing.conversationContext?.attachedDocuments || [],
      });
      await messageRepo.save(aiMessage);

      // Update session
      processing.session.messageCount += 2;
      processing.session.lastMessageAt = new Date();
      await sessionRepo.save(processing.session);
    }

    logger.info('✅ Async query processing complete:', {
      processingId,
      totalTime,
      transformationTime,
      searchTime,
      generationTime,
    });

    // 5.1: Always log user_query, QuerySpec, and top retrieved docs for debugging
    const topDocIds = response.sources?.slice(0, 5).map(s => s.doc_id) || [];
    const topDocNames = response.sources?.slice(0, 5).map(s => s.original_file_name || 'Unknown') || [];
    
    logQueryTransformation({
      timestamp: new Date(),
      raw_query: processing.rawQuery,
      conversation_context: processing.conversationContext as ConversationContext || {},
      query_spec: querySpec,
      retrieval_outcome: {
        results_count: response.sources?.length || 0,
        top_score: response.sources?.[0]?.score,
        top_doc_ids: topDocIds,
        top_doc_names: topDocNames,
      },
    });
  } catch (error: any) {
    logger.error('❌ Async query processing failed:', {
      processingId,
      error: error.message,
      stack: error.stack,
    });

    // Update status to failed
    const processing = await processingRepo.findOne({
      where: { id: processingId },
    });
    if (processing) {
      processing.status = 'failed';
      processing.completedAt = new Date();
      processing.errorMessage = error.message || 'Unknown error';
      await processingRepo.save(processing);
    }
  }
}

/**
 * Create a new processing state and start async processing
 */
export async function createAndProcessQuery(
  userId: string,
  rawQuery: string,
  conversationContext?: ConversationContext,
  searchOptions?: any,
  sessionId?: string
): Promise<QueryProcessingState> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  const userRepo = AppDataSource.getRepository('User');
  const sessionRepo = AppDataSource.getRepository(ChatSession);

  const user = await userRepo.findOne({ where: { id: userId } });
  if (!user) {
    throw new Error('User not found');
  }

  let session: ChatSession | undefined;
  if (sessionId) {
    const foundSession = await sessionRepo.findOne({
      where: { id: sessionId, user: { id: userId } },
    });
    session = foundSession || undefined;
  }

  // Create processing state
  const processing = processingRepo.create({
    user: user as any,
    session: session,
    status: 'pending',
    rawQuery,
    conversationContext: conversationContext as any,
    searchOptions: searchOptions as any,
  });

  const savedProcessing = await processingRepo.save(processing);

  // Start async processing (don't await)
  processQueryAsync(savedProcessing.id).catch((error) => {
    logger.error('❌ Failed to process query asynchronously:', error);
  });

  return savedProcessing;
}

