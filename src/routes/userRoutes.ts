import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

// Get user profile
router.get('/profile', (req, res) => {
  res.json({
    success: true,
    message: 'User routes - coming soon'
  });
});

export default router; 