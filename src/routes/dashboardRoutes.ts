import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { ingestionWorker } from '../workers/ingestionWorker';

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

export default router; 