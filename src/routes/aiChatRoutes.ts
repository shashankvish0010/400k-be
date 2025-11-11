import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import aiService from '../services/aiService';
import { validateAndFixIndexMapping } from '../services/searchService';
import { createAndProcessQuery } from '../services/queryProcessorService';
import { ConversationContext } from '../types/queryTransformation';
import { AppDataSource } from '../Database/config/database';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { QueryProcessingState } from '../Database/models/QueryProcessingState';

// Extend Request type to include user
interface AuthenticatedRequest extends Request {
  user?: {
    id?: string;
    tenantId?: string;
    userId?: string;
  };
}

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

// Send chat message with RAG
router.post('/send', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('🔵 AI Chat API Request received:', {
      method: req.method,
      url: req.url,
      body: req.body,
      user: req.user,
      timestamp: new Date().toISOString()
    });

    const { message, searchOptions = {}, sessionId, searchMode = 'all' } = req.body;
    
    if (!message) {
      console.log('❌ Missing message in request');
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
    let session: ChatSession;
    const sessionRepo = AppDataSource.getRepository(ChatSession);
    const messageRepo = AppDataSource.getRepository(ChatMessage);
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
        return res.status(404).json({ success: false, message: 'Chat session not found' });
      }
      session = foundSession;
    } else {
      // Create new session
      const user = await userRepo.findOne({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      session = sessionRepo.create({
        user,
        title: message.substring(0, 50) + (message.length > 50 ? '...' : ''),
        status: 'active',
        messageCount: 0
      });
      session = await sessionRepo.save(session);
    }

    console.log('🎯 Starting chatWithSearch...');
    
    // Retrieve conversation history for context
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
    }
    
    let response;
    let effectiveSearchOptions = searchOptions;
    
    if (searchMode === 'web') {
      // Simple GPT search without OpenSearch
      console.log('🌐 Using simple GPT search (web mode)');
      response = await aiService.simpleChat(message, {
        tenantId: req.user?.tenantId,
        // Force web search mode to use GPT-5 Chat with specified controls
        model: 'gpt-5-chat-latest',
        // Provider-specific optional controls
        reasoning: { effort: 'minimal' },
        text: { verbosity: 'medium' },
        ...searchOptions
      });
    } else {
      // Determine if we should search in specific documents
      let docIdFilter: string | undefined;
      
      if (searchMode === 'document' && session.attachedDocuments && session.attachedDocuments.length > 0) {
        // For now, we'll search in the first attached document
        // TODO: Implement multi-document search in OpenSearch
        docIdFilter = session.attachedDocuments[0].docId;
        console.log(`📄 Searching within attached documents:`, {
          totalDocuments: session.attachedDocuments.length,
          searchingIn: session.attachedDocuments[0].docName,
          docId: docIdFilter
        });
      } else {
        console.log('🌐 Searching across all documents');
      }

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

      const ragSearchOptions = {
        ...searchOptions,
        maxResults: displayLimit,
        displayLimit,
        llmLimit,
        tenantId: req.user?.tenantId,
        docId: docIdFilter,
        minScore: searchOptions.minScore ?? 0.7,
        searchType: searchOptions.searchType || 'hybrid',
        conversationHistory, // Pass conversation history for context
      };

      // Use RAG with search for context
      response = await aiService.chatWithSearch(message, ragSearchOptions);
      effectiveSearchOptions = ragSearchOptions;
    }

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
      sources: response.sources,
      metadata: {
        model: response.model,
        usage: response.usage,
        searchOptions: effectiveSearchOptions,
        documentMatches: response.documentMatches,
        llmContextChunkIds: response.llmContextChunkIds
      },
      activeDocuments: session.attachedDocuments || []
    });
    await messageRepo.save(aiMessage);

    // Update session
    session.messageCount += 2;
    session.lastMessageAt = new Date();
    await sessionRepo.save(session);

    console.log('✅ Chat response ready, sending to client...');
    console.log('🔍 Response sources debug:', {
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
        sessionId: session.id
      }
    };

    console.log('📤 Sending response:', {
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
    console.error('❌ AI chat error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Chat failed', 
      error: error?.message 
    });
  }
});

// Stream chat message with RAG
router.post('/stream', async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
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
      console.error('Stream error:', error);
      res.status(500).end('Stream error');
    });

  } catch (error: any) {
    console.error('AI chat stream error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Chat stream failed', 
      error: error?.message 
    });
  }
});

// Simple chat without RAG (for testing)
router.post('/simple', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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
    console.error('Simple AI chat error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Simple chat failed', 
      error: error?.message 
    });
  }
});

// Test AI service directly (debug endpoint)
router.post('/debug/test-ai-service', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { message = "Chung" } = req.body;
    
    console.log('🔍 Testing AI service directly with message:', message);
    
    const response = await aiService.chatWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: 3,
      minScore: 0.7,
      searchType: 'hybrid'
    });
    
    console.log('🔍 AI service response:', {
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
    console.error('Test AI service error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Test AI service failed', 
      error: error?.message 
    });
  }
});

// Async chat endpoint - returns processing ID immediately
router.post('/send-async', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('🔵 Async AI Chat API Request received:', {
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
    let session: ChatSession | undefined;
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
        return res.status(404).json({ success: false, message: 'Chat session not found' });
      }
      session = foundSession;
    } else {
      // Create new session
      const user = await userRepo.findOne({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      session = sessionRepo.create({
        user,
        title: message.substring(0, 50) + (message.length > 50 ? '...' : ''),
        status: 'active',
        messageCount: 0
      });
      session = await sessionRepo.save(session);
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

    const effectiveSearchOptions = {
      ...searchOptions,
      maxResults: displayLimit,
      displayLimit,
      llmLimit,
      tenantId: req.user?.tenantId,
      docId: docIdFilter,
      minScore: searchOptions.minScore ?? 0.7,
      searchType: searchOptions.searchType || 'hybrid',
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
    console.error('❌ Async chat error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to start async processing', 
      error: error?.message 
    });
  }
});

// Get processing status and result
router.get('/status/:processingId', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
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
    console.error('❌ Get processing status error:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get processing status', 
      error: error?.message 
    });
  }
});

// Admin endpoint to validate and fix index mapping
router.post('/admin/fix-index', async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    console.log('🔧 Admin request to validate and fix index mapping...');
    await validateAndFixIndexMapping();
    
    return res.json({
      success: true,
      message: 'Index mapping validation completed. Check logs for details.'
    });
  } catch (error: any) {
    console.error('❌ Failed to fix index mapping:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to fix index mapping', 
      error: error?.message 
    });
  }
});

export default router; 