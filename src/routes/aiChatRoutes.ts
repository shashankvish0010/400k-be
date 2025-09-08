import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

// Send chat message
router.post('/send', (req, res) => {
  res.json({
    success: true,
    message: 'AI Chat routes - coming soon'
  });
});

export default router; 