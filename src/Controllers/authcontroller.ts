import { Request, Response } from 'express';
import { AppDataSource } from '../Database/config/database';
import { User } from '../Database/models/User';
import jwt from 'jsonwebtoken';
import logger from '../utils/logger';
import { createSession, deleteSession } from '../services/sessionService';

const userRepository = AppDataSource.getRepository(User);

// Utility function to validate email format
const isValidEmail = (email: string): boolean => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
};

// Utility function to validate password strength
const isValidPassword = (password: string): boolean => {
  // At least 6 characters
  return Boolean(password && password.length >= 6);
};

// Utility function to generate JWT token
const generateToken = (userId: string): string => {
  return jwt.sign(
    { userId },
    process.env.JWT_SECRET || 'your-secret-key',
    { expiresIn: '24h' }
  );
};

// Signup controller
export const signup = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { firstName, lastName, email, password, role = 'client', phone } = req.body;

    // Validation: Check if all required fields are provided
    if (!firstName || !lastName || !email || !password) {
      return res.status(400).json({
        success: false,
        message: 'All fields are required',
        error: 'Missing required fields: firstName, lastName, email, and password'
      });
    }

    // Validation: Check name length
    if (firstName.trim().length < 2 || lastName.trim().length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Invalid name',
        error: 'First and last names must be at least 2 characters long'
      });
    }

    // Validation: Check email format
    if (!isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format',
        error: 'Please provide a valid email address'
      });
    }

    // Validation: Check password strength
    if (!isValidPassword(password)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid password',
        error: 'Password must be at least 6 characters long'
      });
    }

    // Check if user already exists
    const existingUser = await userRepository.findOne({ 
      where: { email: email.toLowerCase() } 
    });
    
    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: 'Account already exists',
        error: 'An account with this email address already exists. Please try logging in instead.'
      });
    }

    // Create new user
    const user = userRepository.create({
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: email.toLowerCase(),
      password,
      role,
      phone
    });

    await userRepository.save(user);

    // Generate JWT token
    const token = generateToken(user.id);

    // Create session in Redis for 60-minute session (non-blocking)
    // If session creation fails, signup still succeeds - session will be created on next request
    createSession(token, {
      userId: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      phone: user.phone,
      isActive: user.isActive
    }).catch((error) => {
      // Log error but don't block signup response
      logger.warn('⚠️ Failed to create session in Redis (non-critical):', error);
    });

    return res.status(201).json({
      success: true,
      message: 'Account created successfully',
      data: {
        user: {
          id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          role: user.role,
          phone: user.phone
        },
        token
      }
    });

  } catch (error: any) {
    logger.error('Signup error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during registration',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
};

// Login controller
export const login = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { email, password } = req.body;

    // Validation: Check if all required fields are provided
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'All fields are required',
        error: 'Missing required fields: email and password'
      });
    }

    // Check if user exists
    const user = await userRepository.findOne({ 
      where: { email: email.toLowerCase() } 
    });
    
    if (!user) {
      return res.status(400).json({
        success: false,
        message: 'Invalid credentials',
        error: 'Email or password is incorrect'
      });
    }

    // Check if user is active
    if (!user.isActive) {
      return res.status(400).json({
        success: false,
        message: 'Account is deactivated',
        error: 'Your account has been deactivated. Please contact support.'
      });
    }

    // Verify password
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(400).json({
        success: false,
        message: 'Invalid credentials',
        error: 'Email or password is incorrect'
      });
    }

    // Update last login
    user.lastLogin = new Date();
    await userRepository.save(user);

    // Generate JWT token
    const token = generateToken(user.id);

    // Create session in Redis for 60-minute session (non-blocking)
    // If session creation fails, login still succeeds - session will be created on next request
    createSession(token, {
      userId: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      phone: user.phone,
      isActive: user.isActive
    }).catch((error) => {
      // Log error but don't block login response
      logger.warn('⚠️ Failed to create session in Redis (non-critical):', error);
    });

    return res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          role: user.role,
          phone: user.phone
        },
        token
      }
    });

  } catch (error: any) {
    logger.error('Login error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during login',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
};

// Get profile controller
export const getProfile = async (req: Request, res: Response): Promise<Response> => {
  try {
    // Get user from auth middleware
    const user = (req as any).user;
    
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized',
        error: 'User not authenticated'
      });
    }

    return res.json({
      success: true,
      message: 'Profile retrieved successfully',
      data: {
        user: {
          id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          role: user.role,
          phone: user.phone,
          lastLogin: user.lastLogin
        }
      }
    });

  } catch (error: any) {
    logger.error('Get profile error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
};

// Logout controller
export const logout = async (req: Request, res: Response): Promise<Response> => {
  try {
    // Get token from header
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
    
    if (!token) {
      return res.status(400).json({
        success: false,
        message: 'No token provided',
        error: 'Token is required for logout'
      });
    }

    // Delete session from Redis
    const deleted = await deleteSession(token);
    
    if (deleted) {
      logger.info('✅ User logged out successfully', {
        token: token.substring(0, 20) + '...'
      });
    } else {
      logger.warn('⚠️ Session not found or already expired during logout');
    }

    return res.json({
      success: true,
      message: 'Logout successful',
      data: {
        loggedOut: true
      }
    });

  } catch (error: any) {
    logger.error('Logout error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during logout',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
    });
  }
}; 