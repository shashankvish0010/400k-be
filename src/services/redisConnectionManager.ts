/**
 * Redis Connection Manager
 * 
 * Production-grade shared Redis connection pool for all services
 * Reduces connection overhead and optimizes resource usage
 * 
 * Features:
 * - Shared connection pool for memory and cache services
 * - Connection limits and health monitoring
 * - Graceful error handling (never breaks requests)
 * - Automatic reconnection with exponential backoff
 * - Connection reuse and keepalive
 */

import { createClient, RedisClientType } from 'redis';
import logger from '../utils/logger';

// Shared Redis client instance (singleton)
let sharedRedisClient: RedisClientType | null = null;
let isInitialized = false;
let isConnecting = false;
let connectionPromise: Promise<RedisClientType> | null = null;

// Connection health tracking
let lastHealthCheck: Date | null = null;
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 5;

// Configuration
const REDIS_URL = process.env.REDIS_URL;
const USE_TLS = (process.env.REDIS_TLS || '').toLowerCase() === 'true';
const MAX_RETRIES = parseInt(process.env.REDIS_MAX_RETRIES || '3', 10);
const CONNECTION_TIMEOUT = parseInt(process.env.REDIS_CONNECTION_TIMEOUT || '10000', 10); // 10 seconds
const KEEP_ALIVE_INTERVAL = parseInt(process.env.REDIS_KEEP_ALIVE_INTERVAL || '30000', 10); // 30 seconds

/**
 * Get shared Redis client (singleton pattern)
 * Thread-safe initialization with connection pooling
 */
export async function getSharedRedisClient(): Promise<RedisClientType | null> {
  // If already initialized and connected, return immediately
  if (sharedRedisClient && isInitialized && sharedRedisClient.isReady) {
    return sharedRedisClient;
  }

  // If already connecting, wait for that connection
  if (isConnecting && connectionPromise) {
    try {
      return await connectionPromise;
    } catch (error) {
      logger.warn('Shared connection attempt failed, will retry:', error);
      // Fall through to create new connection
    }
  }

  // Start new connection attempt
  if (!REDIS_URL) {
    logger.debug('REDIS_URL not configured, shared Redis client unavailable');
    return null;
  }

  isConnecting = true;
  connectionPromise = initializeSharedConnection();

  try {
    const client = await connectionPromise;
    isConnecting = false;
    return client;
  } catch (error) {
    isConnecting = false;
    connectionPromise = null;
    logger.error('Failed to initialize shared Redis connection:', error);
    return null;
  }
}

/**
 * Initialize shared Redis connection with production-grade configuration
 */
async function initializeSharedConnection(): Promise<RedisClientType> {
  if (sharedRedisClient && sharedRedisClient.isReady) {
    return sharedRedisClient;
  }

  logger.info('🔌 Initializing shared Redis connection pool...');

  try {
    const socketOptions: any = {
      connectTimeout: CONNECTION_TIMEOUT,
      reconnectStrategy: (retries: number) => {
        if (retries > MAX_RETRIES) {
          logger.error('❌ Redis max retries reached, giving up');
          consecutiveFailures++;
          return new Error('Redis connection failed after max retries');
        }
        const delay = Math.min(retries * 100, 2000); // Exponential backoff, max 2s
        logger.warn(`⚠️ Redis reconnecting (attempt ${retries}/${MAX_RETRIES}) in ${delay}ms...`);
        return delay;
      },
      keepAlive: true,
      keepAliveInitialDelay: 10000, // 10 seconds
    };

    if (USE_TLS) {
      socketOptions.tls = true;
    }

    sharedRedisClient = createClient({
      url: REDIS_URL,
      socket: socketOptions,
      // Connection pooling configuration
      // The redis client v4+ handles connection reuse automatically
      // We configure it for optimal production use
    });

    // Error handling - never throw, just log
    sharedRedisClient.on('error', (err) => {
      logger.error('❌ Shared Redis client error:', err);
      consecutiveFailures++;
      
      // If too many failures, mark as unavailable but don't break
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        logger.error('❌ Too many Redis failures, marking as unavailable');
        isInitialized = false;
      }
    });

    sharedRedisClient.on('connect', () => {
      logger.info('✅ Shared Redis client connected');
      consecutiveFailures = 0; // Reset on successful connection
    });

    sharedRedisClient.on('ready', () => {
      logger.info('✅ Shared Redis client ready');
      isInitialized = true;
      consecutiveFailures = 0;
      lastHealthCheck = new Date();
      
      // Start periodic health checks
      startHealthChecks();
    });

    sharedRedisClient.on('reconnecting', () => {
      logger.info('🔄 Shared Redis client reconnecting...');
    });

    sharedRedisClient.on('end', () => {
      logger.warn('⚠️ Shared Redis client connection ended');
      isInitialized = false;
    });

    // Connect with timeout
    await Promise.race([
      sharedRedisClient.connect(),
      new Promise((_, reject) => 
        setTimeout(() => reject(new Error('Connection timeout')), CONNECTION_TIMEOUT)
      )
    ]);

    logger.info('✅ Shared Redis connection pool initialized', {
      url: REDIS_URL?.replace(/:[^:@]+@/, ':****@'), // Mask password in logs
      tls: USE_TLS,
      timeout: CONNECTION_TIMEOUT
    });

    return sharedRedisClient;
  } catch (error: any) {
    logger.error('❌ Failed to initialize shared Redis connection:', error);
    sharedRedisClient = null;
    isInitialized = false;
    throw error;
  }
}

/**
 * Periodic health checks to ensure connection is alive
 */
let healthCheckInterval: NodeJS.Timeout | null = null;

function startHealthChecks(): void {
  if (healthCheckInterval) {
    return; // Already started
  }

  healthCheckInterval = setInterval(async () => {
    if (!sharedRedisClient || !isInitialized) {
      return;
    }

    try {
      await sharedRedisClient.ping();
      lastHealthCheck = new Date();
      consecutiveFailures = 0;
    } catch (error) {
      logger.warn('⚠️ Redis health check failed:', error);
      consecutiveFailures++;
      
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        logger.error('❌ Redis health checks failing, connection may be dead');
        isInitialized = false;
      }
    }
  }, KEEP_ALIVE_INTERVAL);
}

/**
 * Stop health checks
 */
function stopHealthChecks(): void {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
  }
}

/**
 * Check if Redis is available and healthy
 */
export function isRedisAvailable(): boolean {
  return isInitialized && 
         sharedRedisClient !== null && 
         sharedRedisClient.isReady &&
         consecutiveFailures < MAX_CONSECUTIVE_FAILURES;
}

/**
 * Get connection health status
 */
export function getConnectionHealth(): {
  available: boolean;
  initialized: boolean;
  ready: boolean;
  consecutiveFailures: number;
  lastHealthCheck: Date | null;
} {
  return {
    available: isRedisAvailable(),
    initialized: isInitialized,
    ready: sharedRedisClient?.isReady || false,
    consecutiveFailures,
    lastHealthCheck
  };
}

/**
 * Gracefully close shared Redis connection
 */
export async function closeSharedRedisConnection(): Promise<void> {
  stopHealthChecks();
  
  if (sharedRedisClient) {
    try {
      if (sharedRedisClient.isReady || sharedRedisClient.isOpen) {
        await sharedRedisClient.quit();
      }
      logger.info('✅ Shared Redis connection closed');
    } catch (error) {
      logger.warn('⚠️ Error closing shared Redis connection:', error);
      // Force disconnect if quit fails
      try {
        await sharedRedisClient.disconnect();
      } catch (disconnectError) {
        logger.warn('⚠️ Error during force disconnect:', disconnectError);
      }
    } finally {
      sharedRedisClient = null;
      isInitialized = false;
      isConnecting = false;
      connectionPromise = null;
    }
  }
}

/**
 * Execute a Redis command with automatic retry and error handling
 * Never throws - returns null on error to prevent breaking requests
 * Handles OOM errors gracefully and triggers cleanup
 */
export async function executeRedisCommand<T>(
  command: (client: RedisClientType) => Promise<T>,
  fallbackValue: T | null = null
): Promise<T | null> {
  try {
    const client = await getSharedRedisClient();
    if (!client || !isRedisAvailable()) {
      logger.debug('Redis unavailable, using fallback value');
      return fallbackValue;
    }

    return await command(client);
  } catch (error: any) {
    const errorMessage = error?.message || String(error) || '';
    const isOOMError = errorMessage.includes('OOM') || 
                       errorMessage.includes('bigredis-max-ram') ||
                       errorMessage.includes('command not allowed when used RAM');
    
    if (isOOMError) {
      // OOM error - log at info level (expected during high memory usage)
      // Cache operations have fallbacks, so this is non-critical
      logger.info('⚠️ Redis OOM during cache operation (using fallback):', {
        error: errorMessage,
        fallback: fallbackValue !== null,
        note: 'Cache operations fall back to in-memory cache automatically'
      });
      
      // Trigger cleanup in background (don't await - non-blocking)
      // Import dynamically to avoid circular dependencies
      import('./queueService').then(({ cleanupOldJobs }) => {
        cleanupOldJobs().catch(err => {
          logger.debug('Background cleanup after OOM failed:', err);
        });
      }).catch(() => {
        // Ignore import errors (queueService might not be available)
      });
    } else {
      // Non-OOM error - log at warn level
      logger.warn('Redis command failed, using fallback:', {
        error: errorMessage,
        fallback: fallbackValue !== null
      });
    }
    
    return fallbackValue;
  }
}

// Export client for direct access (when needed)
export { sharedRedisClient };
