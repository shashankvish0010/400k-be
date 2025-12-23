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
      // TCP keepalive: 5 minutes (300000ms) - prevents connection from being closed by network infrastructure
      keepAliveInterval: 300000,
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
    sharedRedisClient.on('error', (err: any) => {
      const errorMessage = err?.message || String(err) || 'Unknown error';
      
      // Throttle error logging for common connection errors to prevent spam
      const isConnectionError = errorMessage.includes('Socket closed') || 
                                errorMessage.includes('ECONNRESET') || 
                                errorMessage.includes('ETIMEDOUT') ||
                                errorMessage.includes('ECONNREFUSED');
      
      if (isConnectionError) {
        // Log connection errors at debug level (they're handled by reconnection)
        logger.debug('⚠️ Shared Redis client connection error (will reconnect):', {
          error: errorMessage
        });
      } else {
        // Log other errors at error level
        logger.error('❌ Shared Redis client error:', err);
      }
      
      consecutiveFailures++;
      
      // If too many failures, mark as unavailable but don't break
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        if (consecutiveFailures === MAX_CONSECUTIVE_FAILURES) {
          // Only log once when threshold is reached
          logger.error('❌ Too many Redis failures, marking as unavailable');
        }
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
      lastHealthCheckError = null; // Reset error timestamp on reconnection
      
      // Start periodic health checks (restart if they were stopped)
      startHealthChecks();
    });

    sharedRedisClient.on('reconnecting', () => {
      logger.info('🔄 Shared Redis client reconnecting...');
      // Reset failure count on reconnection attempt
      consecutiveFailures = 0;
    });

    sharedRedisClient.on('end', () => {
      logger.warn('⚠️ Shared Redis client connection ended');
      isInitialized = false;
      // Stop health checks when connection ends (they'll restart on reconnect)
      stopHealthChecks();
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
let lastHealthCheckError: Date | null = null;
const HEALTH_CHECK_ERROR_THROTTLE_MS = 60000; // Only log health check errors once per minute

function startHealthChecks(): void {
  if (healthCheckInterval) {
    return; // Already started
  }

  healthCheckInterval = setInterval(async () => {
    if (!sharedRedisClient || !isInitialized) {
      return;
    }

    // Check if client is actually ready before attempting ping
    if (!sharedRedisClient.isReady && !sharedRedisClient.isOpen) {
      // Client is not ready, skip health check (reconnection will handle it)
      return;
    }

    try {
      await sharedRedisClient.ping();
      lastHealthCheck = new Date();
      consecutiveFailures = 0;
      lastHealthCheckError = null; // Reset error timestamp on success
    } catch (error: any) {
      consecutiveFailures++;
      
      // Throttle error logging to prevent spam
      const now = new Date();
      const shouldLogError = !lastHealthCheckError || 
                            (now.getTime() - lastHealthCheckError.getTime()) >= HEALTH_CHECK_ERROR_THROTTLE_MS;
      
      if (shouldLogError) {
        const errorMessage = error?.message || String(error) || 'Unknown error';
        
        // Only log at warn level if it's a connection issue, debug for transient errors
        if (errorMessage.includes('Socket closed') || 
            errorMessage.includes('ECONNRESET') || 
            errorMessage.includes('ETIMEDOUT')) {
          logger.debug('⚠️ Redis health check failed (connection issue):', {
            error: errorMessage,
            consecutiveFailures,
            note: 'Reconnection will be handled automatically'
          });
        } else {
          logger.warn('⚠️ Redis health check failed:', {
            error: errorMessage,
            consecutiveFailures
          });
        }
        
        lastHealthCheckError = now;
      }
      
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        // Only log this once when threshold is reached
        if (consecutiveFailures === MAX_CONSECUTIVE_FAILURES) {
          logger.error('❌ Redis health checks failing, connection may be dead. Stopping health checks temporarily.');
        }
        isInitialized = false;
        // Stop health checks temporarily to prevent spam
        // They will resume when connection is re-established
        stopHealthChecks();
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
 * Execute a Redis command with error handling
 * Returns fallback value on error to prevent breaking requests
 * 
 * FIXED: OOM warnings now verify actual memory usage before logging
 * to prevent false positive warnings when memory is actually fine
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
    const isOOMErrorPattern = errorMessage.includes('OOM') || 
                              errorMessage.includes('bigredis-max-ram') ||
                              errorMessage.includes('command not allowed when used RAM');
    
    // CRITICAL FIX: Verify actual memory usage before logging OOM warnings
    // This prevents false positive warnings when memory is actually fine
    if (isOOMErrorPattern) {
      try {
        // Check actual memory usage to confirm if it's really an OOM error
        const { getRedisMemoryInfo } = await import('./redisMemoryMonitor');
        const memoryInfo = await getRedisMemoryInfo();
        
        // Only log OOM warning if memory usage is actually high (>= 85%)
        // If memory is fine, it's likely a false positive or transient error
        if (memoryInfo && memoryInfo.usagePercentRss >= 85) {
          logger.warn('⚠️ Redis OOM error confirmed (memory usage high), using fallback:', {
            error: errorMessage,
            fallback: fallbackValue !== null,
            usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`,
            usedMemoryRss: memoryInfo.usedMemoryRssHuman,
            maxMemory: memoryInfo.maxMemoryHuman,
            recommendation: 'Memory is at limit. Cleanup jobs or flush memory to DB.'
          });
        } else {
          // Memory is fine, likely a false positive or transient error
          // Log at debug level to avoid noise
          logger.debug('Redis command failed with OOM-like error, but memory usage is normal (likely false positive):', {
            error: errorMessage,
            fallback: fallbackValue !== null,
            usagePercentRss: memoryInfo ? `${memoryInfo.usagePercentRss.toFixed(1)}%` : 'unknown',
            note: 'This may be a transient error or false positive. Monitoring memory usage.'
          });
        }
      } catch (memoryCheckError) {
        // If we can't check memory, log at debug level to avoid noise
        // The error might be real, but we can't confirm without memory info
        logger.debug('Redis command failed with OOM-like error (could not verify memory usage):', {
          error: errorMessage,
          fallback: fallbackValue !== null,
          memoryCheckError: memoryCheckError instanceof Error ? memoryCheckError.message : String(memoryCheckError)
        });
      }
    } else {
      // Not an OOM error, log at debug level
      logger.debug('Redis command failed, using fallback:', {
        error: errorMessage,
        fallback: fallbackValue !== null
      });
    }
    return fallbackValue;
  }
}

// Export client for direct access (when needed)
export { sharedRedisClient };
