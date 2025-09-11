import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import aiService from '../services/aiService';

// Extend Request type to include user
interface AuthenticatedRequest extends Request {
  user?: {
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
    const { message, searchOptions = {} } = req.body;
    
    if (!message) {
      return res.status(400).json({ 
        success: false, 
        message: 'Message is required' 
      });
    }

    // Use RAG with search for context
    const response = await aiService.chatWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: searchOptions.maxResults || 5,
      minScore: searchOptions.minScore || 0.7,
      searchType: searchOptions.searchType || 'hybrid',
      ...searchOptions
    });

    return res.json({
      success: true,
      data: {
        response: response.text,
        model: response.model,
        usage: response.usage
      }
    });
  } catch (error: any) {
    console.error('AI chat error:', error);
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

export default router; 