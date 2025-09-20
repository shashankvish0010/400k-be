import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AppDataSource } from '../Database/config/database';
import { User } from '../Database/models/User';

const userRepository = AppDataSource.getRepository(User);

export const authenticateToken = async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
  try {
    console.log('🔐 Auth middleware - Request details:', {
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
    
    console.log('🔑 Token extraction:', {
      authHeader: authHeader ? 'Present' : 'Not present',
      token: token ? 'Present' : 'Not present',
      tokenLength: token ? token.length : 0
    });
    
    if (!token) {
      console.log('❌ No token provided');
      return res.status(401).json({
        success: false,
        message: 'Access denied. No token provided.',
        error: 'Token is required for authentication'
      });
    }

    // Verify token
    console.log('🔍 Verifying token...');
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key') as any;
    console.log('✅ Token decoded successfully:', {
      userId: decoded.userId,
      iat: decoded.iat,
      exp: decoded.exp,
      currentTime: Math.floor(Date.now() / 1000)
    });
    
    // Get user from database
    console.log('👤 Looking up user in database...');
    const user = await userRepository.findOne({ where: { id: decoded.userId } });
    
    if (!user) {
      console.log('❌ User not found in database:', { userId: decoded.userId });
      return res.status(401).json({
        success: false,
        message: 'Invalid token.',
        error: 'User not found'
      });
    }
    
    console.log('✅ User found:', {
      id: user.id,
      email: user.email,
      isActive: user.isActive
    });

    // Check if user is active
    if (!user.isActive) {
      console.log('❌ User account is deactivated:', { userId: user.id, isActive: user.isActive });
      return res.status(401).json({
        success: false,
        message: 'Account is deactivated.',
        error: 'Your account has been deactivated. Please contact support.'
      });
    }

    // Add user to request object
    console.log('✅ Authentication successful, proceeding to route handler');
    (req as any).user = user;
    next();
    
  } catch (error) {
    console.error('❌ Auth middleware error:', error);
    
    if (error instanceof jwt.JsonWebTokenError) {
      console.log('❌ JWT verification failed:', error.message);
      return res.status(401).json({
        success: false,
        message: 'Invalid token.',
        error: 'Token is not valid'
      });
    }
    
    if (error instanceof jwt.TokenExpiredError) {
      console.log('❌ Token expired:', error.message);
      return res.status(401).json({
        success: false,
        message: 'Token expired.',
        error: 'Please login again'
      });
    }
    
    console.log('❌ Unexpected auth error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error in auth middleware',
      error: 'Internal server error'
    });
  }
}; 