import { Router } from 'express';
import { signup, login, getProfile } from '../Controllers/authcontroller';
import { authenticateToken } from '../middleware/auth';

const router = Router();

// Authentication routes
router.post('/signup', signup);
router.post('/login', login);

// Protected routes
router.get('/profile', authenticateToken, getProfile);

export default router; 