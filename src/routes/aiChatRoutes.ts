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
    const { getQueueMetrics } = await import('../services/queueService');
    const metrics = await getQueueMetrics();
    return res.json({ success: true, data: metrics });
  } catch (error: any) {
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get queue metrics', 
      error: error?.message 
    });
  }
});

// Queue health endpoint
router.get('/health/queue', async (req, res) => {
  try {
    const { getQueueHealth } = await import('../services/queueService');
    const health = await getQueueHealth();
    const statusCode = health.healthy ? 200 : 503;
    return res.status(statusCode).json({ 
      success: health.healthy, 
      data: health 
    });
  } catch (error: any) {
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get queue health', 
      error: error?.message 
    });
  }
});

// Queue observability endpoint (metrics + alerts)
router.get('/observability/queue', async (req, res) => {
  try {
    const { getObservabilityMetrics } = await import('../services/queueObservabilityService');
    const observability = await getObservabilityMetrics();
    return res.json({ 
      success: true, 
      data: observability 
    });
  } catch (error: any) {
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get queue observability', 
      error: error?.message 
    });
  }
});

export default router; 