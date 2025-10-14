import { Router, Request, Response } from 'express';
import { AppDataSource } from '../Database/config/database';
import { ChatSession } from '../Database/models/ChatSession';
import { ChatMessage } from '../Database/models/ChatMessage';
import { authenticateToken } from '../middleware/auth';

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

// Get all chat sessions for a user
router.get('/sessions', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const sessionRepo = AppDataSource.getRepository(ChatSession);
    const sessions = await sessionRepo.find({
      where: { 
        user: { id: userId },
        status: 'active'
      },
      order: { lastMessageAt: 'DESC' },
      take: 20 // Limit to 20 most recent sessions
    });

    return res.json({
      success: true,
      data: sessions
    });
  } catch (error: any) {
    console.error('Error fetching chat sessions:', error);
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
    console.error('Error creating chat session:', error);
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

    if (!session) {
      return res.status(404).json({ success: false, message: 'Chat session not found' });
    }

    const limitNum = Math.min(parseInt(limit as string) || 50, 100); // Cap at 100 messages
    const offsetNum = parseInt(offset as string) || 0;

    const [messages, total] = await messageRepo.findAndCount({
      where: { session: { id: sessionId } },
      order: { createdAt: 'DESC' }, // Get most recent first
      take: limitNum,
      skip: offsetNum
    });

    // Reverse to get chronological order
    messages.reverse();

    return res.json({
      success: true,
      data: {
        messages,
        pagination: {
          total,
          limit: limitNum,
          offset: offsetNum,
          hasMore: offsetNum + limitNum < total
        }
      }
    });
  } catch (error: any) {
    console.error('Error fetching chat messages:', error);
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
    console.error('Error updating chat session:', error);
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
    console.error('Error deleting chat session:', error);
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
    console.error('Error archiving chat session:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to archive chat session',
      error: error?.message 
    });
  }
});

export default router;
