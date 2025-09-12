import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import aiService from '../services/aiService';
import { validateAndFixIndexMapping } from '../services/searchService';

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
    console.log('🔵 AI Chat API Request received:', {
      method: req.method,
      url: req.url,
      body: req.body,
      user: req.user,
      timestamp: new Date().toISOString()
    });

    const { message, searchOptions = {} } = req.body;
    
    if (!message) {
      console.log('❌ Missing message in request');
      return res.status(400).json({ 
        success: false, 
        message: 'Message is required' 
      });
    }

    console.log('🎯 Starting chatWithSearch...');
    // Use RAG with search for context
    const response = await aiService.chatWithSearch(message, {
      tenantId: req.user?.tenantId,
      maxResults: searchOptions.maxResults || 5,
      minScore: searchOptions.minScore || 0.7,
      searchType: searchOptions.searchType || 'hybrid',
      ...searchOptions
    });

    console.log('✅ Chat response ready, sending to client...');
    const apiResponse = {
      success: true,
      message: 'Message processed successfully',
      data: {
        response: response.text,
        model: response.model,
        usage: response.usage
      }
    };

    console.log('📤 Sending response:', {
      success: apiResponse.success,
      message: apiResponse.message,
      responseLength: response.text.length,
      model: response.model,
      hasUsage: !!response.usage,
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