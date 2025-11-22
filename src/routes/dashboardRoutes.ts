import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { ingestionWorker } from '../workers/ingestionWorker';
import { getQueueMessageCount } from '../services/sqsService';
import logger from '../utils/logger';

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

// Get dashboard data
router.get('/data', (req, res) => {
  res.json({
    success: true,
    message: 'Dashboard routes - coming soon'
  });
});

// Get ingestion worker health status
router.get('/worker-health', (req, res) => {
  const health = ingestionWorker.getHealthStatus();
  res.json({
    success: true,
    message: 'Worker health status retrieved',
    data: health
  });
});

// Get document processing statistics
// Only shows pending documents from SQS queue
router.get('/processing-stats', async (req: any, res) => {
  try {
    // Count pending documents from SQS queue
    // This is the approximate number of messages waiting to be processed
    const pendingDocuments = await getQueueMessageCount();
    
    const stats = {
      pendingDocuments,
      // Keep these for backward compatibility but set to 0
      totalDocuments: 0,
      processedDocuments: 0,
      progressPercentage: 0
    };
    
    logger.info('📊 Processing Stats:', stats);
    
    res.json({
      success: true,
      message: 'Processing statistics retrieved',
      data: stats
    });
    
  } catch (error: any) {
    logger.error('❌ Failed to get processing stats:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get processing statistics',
      error: error.message
    });
  }
});

export default router; 