import { Router, Request, Response } from 'express';
import { AppDataSource } from '../Database/config/database';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { authenticateToken } from '../middleware/auth';
import { hydrateMemoryToRedis } from '../services/redisMemoryService';
import logger from '../utils/logger';

interface AuthenticatedRequest extends Request {
  user?: {
    id?: string;
    userId?: string;
    tenantId?: string;
  };
}

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

// Get all chat sessions for a user with pagination
router.get('/sessions', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    // Pagination parameters
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, parseInt(req.query.limit as string) || 10); // Default 10 per page
    const maxTotalSessions = 50; // Total limit of 50 chats per user
    const skip = (page - 1) * limit;

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    // Get total count (we'll cap it at 50 for display purposes)
    const [, totalCount] = await sessionRepo.findAndCount({
      where: { 
        user: { id: userId },
        status: 'active'
      }
    });

    // Calculate effective total (capped at 50)
    const total = Math.min(totalCount, maxTotalSessions);
    
    // Ensure we don't skip beyond the max total
    const effectiveSkip = Math.min(skip, maxTotalSessions);
    const effectiveTake = Math.min(limit, maxTotalSessions - effectiveSkip);

    // Get paginated sessions using database-level pagination
    const sessions = await sessionRepo.find({
      where: { 
        user: { id: userId },
        status: 'active'
      },
      order: { lastMessageAt: 'DESC' },
      take: effectiveTake,
      skip: effectiveSkip
    });

    const totalPages = Math.ceil(total / limit);
    const hasMore = page < totalPages;

    return res.json({
      success: true,
      data: sessions,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore,
        hasPrevious: page > 1
      }
    });
  } catch (error: any) {
    logger.error('Error fetching chat sessions:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch chat sessions',
      error: error?.message 
    });
  }
});

// Create a new chat session
router.post('/sessions', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const { title, description } = req.body;
    
    const sessionRepo = AppDataSource.getRepository(ChatSession);
    const userRepo = AppDataSource.getRepository('User');
    
    const user = await userRepo.findOne({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const session = sessionRepo.create({
      user,
      title: title || 'New Chat',
      description: description || null,
      status: 'active',
      messageCount: 0
    });

    const savedSession = await sessionRepo.save(session);

    return res.status(201).json({
      success: true,
      data: savedSession
    });
  } catch (error: any) {
    logger.error('Error creating chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to create chat session',
      error: error?.message 
    });
  }
});

// Get messages for a specific chat session with pagination
router.get('/sessions/:sessionId/messages', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    const { limit = '50', offset = '0' } = req.query;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    const messageRepo = AppDataSource.getRepository(ChatMessage);

    // Verify session belongs to user
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    // Hydrate memory from DB to Redis when session is opened
    if (session) {
      try {
        await hydrateMemoryToRedis(sessionId);
      } catch (error) {
        logger.warn('Failed to hydrate memory to Redis:', error);
        // Continue anyway, not critical
      }
    }

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    const limitNum = Math.min(parseInt(limit as string) || 50, 100); // Cap at 100 messages
    const offsetNum = parseInt(offset as string) || 0;

    // ✅ FIX: Read from Redis first (fast), fallback to DB
    // This implements read-through caching pattern
    const { getMessagesFromRedis } = await import('../services/redisMessageService');
    const { messages: redisMessages, total, fromRedis } = await getMessagesFromRedis(
      sessionId,
      limitNum,
      offsetNum
    );

    // Convert to ChatMessage format (ensure createdAt is Date object)
    const messages = redisMessages.map((msg: any) => ({
      ...msg,
      createdAt: msg.createdAt ? new Date(msg.createdAt) : new Date(),
      // Ensure session and user are properly structured if needed
      session: session,
      user: { id: msg.userId || userId } as any
    }));

    return res.json({
      success: true,
      data: {
        messages,
        pagination: {
          total,
          limit: limitNum,
          offset: offsetNum,
          hasMore: offsetNum + limitNum < total
        },
        fromRedis // Indicate if data came from Redis or DB
      }
    });
  } catch (error: any) {
    logger.error('Error fetching chat messages:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to fetch chat messages',
      error: error?.message 
    });
  }
});

// Update chat session (title, description, etc.)
router.put('/sessions/:sessionId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    const { title, description, status } = req.body;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    if (title) session.title = title;
    if (description !== undefined) session.description = description;
    if (status) session.status = status;

    const updatedSession = await sessionRepo.save(session);

    return res.json({
      success: true,
      data: updatedSession
    });
  } catch (error: any) {
    logger.error('Error updating chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to update chat session',
      error: error?.message 
    });
  }
});

// Delete a chat session
router.delete('/sessions/:sessionId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    // Soft delete by changing status
    session.status = 'deleted';
    await sessionRepo.save(session);

    return res.json({
      success: true,
      message: 'Chat session deleted successfully'
    });
  } catch (error: any) {
    logger.error('Error deleting chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to delete chat session',
      error: error?.message 
    });
  }
});

// Archive a chat session
router.post('/sessions/:sessionId/archive', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    session.status = 'archived';
    await sessionRepo.save(session);

    return res.json({
      success: true,
      message: 'Chat session archived successfully'
    });
  } catch (error: any) {
    logger.error('Error archiving chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to archive chat session',
      error: error?.message 
    });
  }
});

// Attach a document to a chat session
router.post('/sessions/:sessionId/attach-document', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    const { docId, docName, s3Key } = req.body;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    if (!docId || !s3Key) {
      return res.status(400).json({ 
        success: false, 
        message: 'Document ID and S3 key are required' 
      });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    // Initialize attachedDocuments array if it doesn't exist
    if (!session.attachedDocuments) {
      session.attachedDocuments = [];
    }

    // Check if document is already attached
    const existingDoc = session.attachedDocuments.find(doc => doc.docId === docId);
    if (existingDoc) {
      return res.status(400).json({ 
        success: false, 
        message: 'Document is already attached to this session' 
      });
    }

    // Add document to the array
    session.attachedDocuments.push({
      docId,
      docName: docName || 'Unknown Document',
      s3Key,
      uploadedAt: new Date().toISOString()
    });

    const updatedSession = await sessionRepo.save(session);

    logger.info(`✅ Document attached to session ${sessionId}:`, {
      docId,
      docName,
      s3Key,
      totalDocuments: session.attachedDocuments.length
    });

    return res.json({
      success: true,
      message: 'Document attached to chat session successfully',
      data: updatedSession
    });
  } catch (error: any) {
    logger.error('Error attaching document to chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to attach document to chat session',
      error: error?.message 
    });
  }
});

// Attach multiple documents to a chat session
router.post('/sessions/:sessionId/attach-documents', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    const { documents } = req.body; // Array of { docId, docName, s3Key }
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    if (!documents || !Array.isArray(documents) || documents.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Documents array is required and must not be empty' 
      });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    // Initialize attachedDocuments array if it doesn't exist
    if (!session.attachedDocuments) {
      session.attachedDocuments = [];
    }

    const now = new Date().toISOString();
    let addedCount = 0;
    const errors: string[] = [];

    // Add each document
    for (const doc of documents) {
      if (!doc.docId || !doc.s3Key) {
        errors.push(`Document missing required fields: ${doc.docName || 'Unknown'}`);
        continue;
      }

      // Check if document is already attached
      const existingDoc = session.attachedDocuments.find(existing => existing.docId === doc.docId);
      if (existingDoc) {
        errors.push(`Document already attached: ${doc.docName || doc.docId}`);
        continue;
      }

      session.attachedDocuments.push({
        docId: doc.docId,
        docName: doc.docName || 'Unknown Document',
        s3Key: doc.s3Key,
        uploadedAt: now
      });
      addedCount++;
    }

    const updatedSession = await sessionRepo.save(session);

    logger.info(`✅ ${addedCount} documents attached to session ${sessionId}:`, {
      addedCount,
      totalDocuments: session.attachedDocuments.length,
      errors: errors.length
    });

    return res.json({
      success: true,
      message: `${addedCount} documents attached successfully`,
      data: {
        session: updatedSession,
        addedCount,
        errors: errors.length > 0 ? errors : undefined
      }
    });
  } catch (error: any) {
    logger.error('Error attaching documents to chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to attach documents to chat session',
      error: error?.message 
    });
  }
});

// Detach a specific document from a chat session
router.delete('/sessions/:sessionId/detach-document/:docId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId, docId } = req.params;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    if (!session.attachedDocuments || session.attachedDocuments.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'No documents attached to this session' 
      });
    }

    // Find and remove the specific document
    const initialLength = session.attachedDocuments.length;
    session.attachedDocuments = session.attachedDocuments.filter(doc => doc.docId !== docId);
    
    if (session.attachedDocuments.length === initialLength) {
      return res.status(404).json({ 
        success: false, 
        message: 'Document not found in this session' 
      });
    }

    const updatedSession = await sessionRepo.save(session);

    logger.info(`✅ Document ${docId} detached from session ${sessionId}. Remaining: ${session.attachedDocuments.length}`);

    return res.json({
      success: true,
      message: 'Document detached from chat session successfully',
      data: updatedSession
    });
  } catch (error: any) {
    logger.error('Error detaching document from chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to detach document from chat session',
      error: error?.message 
    });
  }
});

// Detach all documents from a chat session
router.delete('/sessions/:sessionId/detach-all-documents', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    const { sessionId } = req.params;
    
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    
    const session = await sessionRepo.findOne({
      where: { 
        id: sessionId,
        user: { id: userId }
      }
    });

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    const documentCount = session.attachedDocuments?.length || 0;
    session.attachedDocuments = [];

    const updatedSession = await sessionRepo.save(session);

    logger.info(`✅ All ${documentCount} documents detached from session ${sessionId}`);

    return res.json({
      success: true,
      message: `All ${documentCount} documents detached from chat session successfully`,
      data: updatedSession
    });
  } catch (error: any) {
    logger.error('Error detaching all documents from chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to detach all documents from chat session',
      error: error?.message 
    });
  }
});

export default router;
