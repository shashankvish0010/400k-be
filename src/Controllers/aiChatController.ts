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
import { sanitizeSourceText } from '../utils/sourceUtils';
import { trackError } from '../services/monitoringService';
import { getDefaultModel } from '../utils/modelUtils';
import logger from '../utils/logger';
import { querySpecStateManager } from '../services/querySpecStateManager';
import { createProcessingState } from '../services/processingStateService';
import { processMessageAsync } from '../services/asyncMessageProcessor';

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
    
    // Retrieve conversation context for processing state
    const { conversationContext } = await getConversationContext(sessionId, session);

    // Create processing state immediately
    const processingState = await createProcessingState(
      userId,
      message,
      sessionId,
      conversationContext,
      searchOptions
    );

    // Start async processing in background (don't await)
    processMessageAsync({
      processingId: processingState.id,
      message,
      userId,
      sessionId,
      searchMode,
      searchOptions,
      tenantId: req.user?.tenantId,
    }).catch((error) => {
      logger.error(`Background processing failed for ${processingState.id}:`, error);
    });

    // Return processingId immediately
    return res.json({
      success: true,
      message: 'Processing started',
      data: {
        processingId: processingState.id,
        status: processingState.status,
        currentStep: processingState.currentStepMessage,
        sessionId: session.id,
        createdAt: processingState.createdAt,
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
 * Handle no context scenario - return simple message that nothing was found
 */
async function handleNoContextScenario(
  message: string,
  functionCalled: any,
  tenantId: string | undefined,
  response: any
): Promise<any> {
  logger.warn('No RAG context found - returning no results message');
  
  // Generate a simple message using LLM if response is empty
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
      // Fallback to simple static message
      response.text = "I couldn't find any documents matching your query in the database. Please try rephrasing your question or check if the documents you're looking for have been uploaded and processed.";
    }
  }
  
  // Clear sources and documentMatches since we have no matching documents
  response.sources = [];
  response.documentMatches = [];
  response.llmContextChunkIds = [];
  response.similarFiles = [];
  response.processingInfo = undefined;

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

