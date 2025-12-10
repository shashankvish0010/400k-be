import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { 
  sendMessage, 
  streamMessage, 
  sendAsyncMessage, 
  simpleChat, 
  testAiService, 
  getProcessingStatus, 
  fixIndexMapping 
} from '../Controllers/aiChatController';

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

// Send chat message with RAG
router.post('/send', sendMessage);

// Stream chat message with RAG
router.post('/stream', streamMessage);

// Simple chat without RAG (for testing)
router.post('/simple', simpleChat);

// Test AI service directly (debug endpoint)
router.post('/debug/test-ai-service', testAiService);

// Async chat endpoint - returns processing ID immediately
router.post('/send-async', sendAsyncMessage);

// Get processing status and result (supports both queue jobs and legacy processing)
router.get('/status/:processingId', getProcessingStatus);

// Get queue job status (alias for consistency)
router.get('/job/:jobId', getProcessingStatus);

// Admin endpoint to validate and fix index mapping
router.post('/admin/fix-index', fixIndexMapping);

// Queue metrics endpoint
router.get('/metrics/queue', async (req, res) => {
  try {
    const { getMetrics } = await import('../services/queueMetricsService');
    const metrics = await getMetrics();
    return res.json({ success: true, data: metrics });
  } catch (error: any) {
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get queue metrics', 
      error: error?.message 
    });
  }
});

export default router; 