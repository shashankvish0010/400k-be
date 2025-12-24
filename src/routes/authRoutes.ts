import { Router } from 'express';
import { signup, login, getProfile, logout } from '../Controllers/authcontroller';
import { authenticateToken } from '../middleware/auth';

const router = Router();

// Authentication routes
router.post('/signup', signup);
router.post('/login', login);

// Protected routes
router.get('/profile', authenticateToken, getProfile);
router.post('/logout', authenticateToken, logout);

export default router; 