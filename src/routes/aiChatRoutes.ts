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
import { getQueueMetrics } from '../services/queueService';
import { getQueueHealth } from '../services/queueService';
import { getObservabilityMetrics } from '../services/queueObservabilityService';
import { getConnectionHealth } from '../services/redisConnectionManager';
import { isRedisAvailable } from '../services/redisConnectionManager';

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

// Redis connection health endpoint
router.get('/health/redis-connections', async (req, res) => {
  try {
    const health = getConnectionHealth();
    const available = isRedisAvailable();
    
    // Get BullMQ connection info (queues use their own connections)
    const queueMetrics = await getQueueMetrics();
    
    return res.json({
      success: true,
      data: {
        sharedConnection: {
          ...health,
          available // Override with current status
        },
        bullMQ: {
          queues: 2, // Standard + Priority
          workers: 2, // Standard + Priority
          totalConnections: '4+ (managed by BullMQ/ioredis)',
          metrics: queueMetrics
        },
        summary: {
          totalRedisConnections: '~6+ (1 shared + 4+ BullMQ)',
          connectionSharing: 'Memory and Cache services share 1 connection',
          recommendation: available 
            ? 'All connections healthy' 
            : 'Shared connection unavailable - check Redis configuration'
        }
      }
    });
  } catch (error: any) {
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to get Redis connection health', 
      error: error?.message 
    });
  }
});

export default router; 