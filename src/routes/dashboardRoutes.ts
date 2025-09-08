import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';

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

export default router; 