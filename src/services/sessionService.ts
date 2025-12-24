/**
 * Session Service
 * 
 * Manages user sessions using Redis with 60-minute TTL
 * Follows industry best practices for SaaS applications:
 * - Fast session lookups (no database queries)
 * - Automatic session expiration
 * - Session refresh on activity
 * - Graceful fallback to database if Redis unavailable
 */

import { getSharedRedisClient, isRedisAvailable, executeRedisCommand } from './redisConnectionManager';
import logger from '../utils/logger';

// Session configuration
const SESSION_TTL_SECONDS = 60 * 60; // 60 minutes
const SESSION_KEY_PREFIX = 'session:';
const SESSION_REFRESH_THRESHOLD = 5 * 60; // Refresh if less than 5 minutes remaining

/**
 * Session data structure
 */
export interface SessionData {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  phone?: string;
  isActive: boolean;
  createdAt: string;
  lastActivity: string;
}

/**
 * User data for creating a session (without timestamps)
 */
export interface UserSessionData {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  phone?: string;
  isActive: boolean;
}

/**
 * Create a new session in Redis
 * @param token - JWT token (used as session ID)
 * @param userData - User data to store in session
 * @returns Promise<boolean> - true if session was created successfully
 */
export async function createSession(token: string, userData: UserSessionData): Promise<boolean> {
  try {
    const sessionKey = `${SESSION_KEY_PREFIX}${token}`;
    const sessionData: SessionData = {
      ...userData,
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString()
    };

    const success = await executeRedisCommand(
      async (client) => {
        await client.setEx(sessionKey, SESSION_TTL_SECONDS, JSON.stringify(sessionData));
        return true;
      },
      false
    );

    if (success) {
      logger.debug('✅ Session created in Redis', {
        userId: userData.userId,
        sessionKey: sessionKey.substring(0, 20) + '...'
      });
    } else {
      logger.warn('⚠️ Failed to create session in Redis (Redis unavailable)');
    }

    return success || false;
  } catch (error) {
    logger.error('❌ Error creating session:', error);
    return false;
  }
}

/**
 * Get session data from Redis
 * @param token - JWT token (session ID)
 * @returns Promise<SessionData | null> - Session data or null if not found/expired
 */
export async function getSession(token: string): Promise<SessionData | null> {
  try {
    const sessionKey = `${SESSION_KEY_PREFIX}${token}`;
    
    const sessionData = await executeRedisCommand(
      async (client) => {
        const data = await client.get(sessionKey);
        if (!data) {
          return null;
        }
        return JSON.parse(data) as SessionData;
      },
      null
    );

    if (!sessionData) {
      return null;
    }

    // Check if session is still valid
    const lastActivity = new Date(sessionData.lastActivity);
    const now = new Date();
    const timeSinceActivity = (now.getTime() - lastActivity.getTime()) / 1000;

    if (timeSinceActivity > SESSION_TTL_SECONDS) {
      // Session expired, remove it
      await deleteSession(token);
      return null;
    }

    // Refresh session if it's close to expiring (sliding window)
    const ttl = await getSessionTTL(token);
    if (ttl !== null && ttl < SESSION_REFRESH_THRESHOLD) {
      await refreshSession(token, sessionData);
    } else {
      // Update last activity timestamp
      sessionData.lastActivity = new Date().toISOString();
      await executeRedisCommand(
        async (client) => {
          await client.setEx(sessionKey, SESSION_TTL_SECONDS, JSON.stringify(sessionData));
        },
        undefined
      );
    }

    return sessionData;
  } catch (error) {
    logger.error('❌ Error getting session:', error);
    return null;
  }
}

/**
 * Refresh session TTL (sliding window expiration)
 * @param token - JWT token (session ID)
 * @param sessionData - Current session data
 */
async function refreshSession(token: string, sessionData: SessionData): Promise<void> {
  try {
    const sessionKey = `${SESSION_KEY_PREFIX}${token}`;
    sessionData.lastActivity = new Date().toISOString();

    await executeRedisCommand(
      async (client) => {
        await client.setEx(sessionKey, SESSION_TTL_SECONDS, JSON.stringify(sessionData));
      },
      undefined
    );

    logger.debug('✅ Session refreshed', {
      userId: sessionData.userId
    });
  } catch (error) {
    logger.warn('⚠️ Error refreshing session:', error);
  }
}

/**
 * Get remaining TTL for a session
 * @param token - JWT token (session ID)
 * @returns Promise<number | null> - TTL in seconds or null if session doesn't exist
 */
async function getSessionTTL(token: string): Promise<number | null> {
  try {
    const sessionKey = `${SESSION_KEY_PREFIX}${token}`;
    
    const ttl = await executeRedisCommand(
      async (client) => {
        return await client.ttl(sessionKey);
      },
      null
    );

    return ttl;
  } catch (error) {
    logger.warn('⚠️ Error getting session TTL:', error);
    return null;
  }
}

/**
 * Delete a session from Redis
 * @param token - JWT token (session ID)
 * @returns Promise<boolean> - true if session was deleted successfully
 */
export async function deleteSession(token: string): Promise<boolean> {
  try {
    const sessionKey = `${SESSION_KEY_PREFIX}${token}`;
    
    const success = await executeRedisCommand(
      async (client) => {
        const result = await client.del(sessionKey);
        return result > 0;
      },
      false
    );

    if (success) {
      logger.debug('✅ Session deleted from Redis', {
        sessionKey: sessionKey.substring(0, 20) + '...'
      });
    }

    return success || false;
  } catch (error) {
    logger.error('❌ Error deleting session:', error);
    return false;
  }
}

/**
 * Delete all sessions for a user (useful for logout from all devices)
 * @param userId - User ID
 * @returns Promise<number> - Number of sessions deleted
 */
export async function deleteAllUserSessions(userId: string): Promise<number> {
  try {
    if (!isRedisAvailable()) {
      logger.warn('⚠️ Redis unavailable, cannot delete user sessions');
      return 0;
    }

    const client = await getSharedRedisClient();
    if (!client) {
      return 0;
    }

    // Scan for all sessions matching the user
    let deletedCount = 0;
    let cursor = 0;

    do {
      const result = await client.scan(cursor, {
        MATCH: `${SESSION_KEY_PREFIX}*`,
        COUNT: 100
      });

      cursor = result.cursor;

      // Check each session and delete if it matches the user
      for (const key of result.keys) {
        try {
          const data = await client.get(key);
          if (data) {
            const sessionData = JSON.parse(data) as SessionData;
            if (sessionData.userId === userId) {
              await client.del(key);
              deletedCount++;
            }
          }
        } catch (error) {
          // Skip invalid session data
          logger.debug('⚠️ Invalid session data, skipping:', error);
        }
      }
    } while (cursor !== 0);

    if (deletedCount > 0) {
      logger.info('✅ Deleted all user sessions', {
        userId,
        count: deletedCount
      });
    }

    return deletedCount;
  } catch (error) {
    logger.error('❌ Error deleting all user sessions:', error);
    return 0;
  }
}

/**
 * Check if Redis is available for session management
 * @returns boolean
 */
export function isSessionServiceAvailable(): boolean {
  return isRedisAvailable();
}

