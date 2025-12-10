import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AppDataSource } from '../Database/config/database';
import { User } from '../Database/models/User';
import logger from '../utils/logger';

export const authenticateToken = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
  try {
    logger.info('🔐 Auth middleware - Request details:', {
      method: req.method,
      url: req.url,
      headers: {
        authorization: req.headers['authorization'] ? 'Bearer [REDACTED]' : 'Not provided',
        'content-type': req.headers['content-type'],
        'user-agent': req.headers['user-agent']
      },
      body: req.body ? 'Present' : 'Not present'
    });

    // Get token from header
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
    
    logger.info('🔑 Token extraction:', {
      authHeader: authHeader ? 'Present' : 'Not present',
      token: token ? 'Present' : 'Not present',
      tokenLength: token ? token.length : 0
    });
    
    if (!token) {
      logger.info('❌ No token provided');
      return res.status(401).json({
        success: false,
        message: 'Access denied. No token provided.',
        error: 'Token is required for authentication'
      });
    }

    // Verify token
    logger.info('🔍 Verifying token...');
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key') as any;
    logger.info('✅ Token decoded successfully:', {
      userId: decoded.userId,
      iat: decoded.iat,
      exp: decoded.exp,
      currentTime: Math.floor(Date.now() / 1000)
    });
    
    // Get user from database - ensure database is initialized
    logger.info('👤 Looking up user in database...');
    
    // Wait for database initialization with retry (max 3 seconds)
    if (!AppDataSource.isInitialized) {
      logger.warn('⚠️ Database not initialized, waiting for connection...');
      const maxWaitTime = 3000; // 3 seconds
      const checkInterval = 100; // Check every 100ms
      const startTime = Date.now();
      
      while (!AppDataSource.isInitialized && (Date.now() - startTime) < maxWaitTime) {
        await new Promise(resolve => setTimeout(resolve, checkInterval));
      }
      
      if (!AppDataSource.isInitialized) {
        logger.error('❌ Database not initialized after waiting');
        return res.status(503).json({
          success: false,
          message: 'Database connection not available. Please try again in a moment.',
          error: 'Service temporarily unavailable'
        });
      }
      
      logger.info('✅ Database initialized after wait');
    }
    
    const userRepository = AppDataSource.getRepository(User);
    const user = await userRepository.findOne({ where: { id: decoded.userId } });
    
    if (!user) {
      logger.info('❌ User not found in database:', { userId: decoded.userId });
      return res.status(401).json({
        success: false,
        message: 'Invalid token.',
        error: 'User not found'
      });
    }
    
    logger.info('✅ User found:', {
      id: user.id,
      email: user.email,
      isActive: user.isActive
    });

    // Check if user is active
    if (!user.isActive) {
      logger.info('❌ User account is deactivated:', { userId: user.id, isActive: user.isActive });
      return res.status(401).json({
        success: false,
        message: 'Account is deactivated.',
        error: 'Your account has been deactivated. Please contact support.'
      });
    }

    // Add user to request object
    logger.info('✅ Authentication successful, proceeding to route handler');
    (req as any).user = user;
    next();
    
  } catch (error) {
    logger.error('❌ Auth middleware error:', error);
    
    if (error instanceof jwt.JsonWebTokenError) {
      logger.info('❌ JWT verification failed:', error.message);
      return res.status(401).json({
        success: false,
        message: 'Invalid token.',
        error: 'Token is not valid'
      });
    }
    
    if (error instanceof jwt.TokenExpiredError) {
      logger.info('❌ Token expired:', error.message);
      return res.status(401).json({
        success: false,
        message: 'Token expired.',
        error: 'Please login again'
      });
    }
    
    logger.info('❌ Unexpected auth error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error in auth middleware',
      error: 'Internal server error'
    });
  }
}; 