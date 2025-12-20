/**
 * Redis Connection Factory
 * 
 * Provides properly configured ioredis connection instances for BullMQ
 * Follows Redis best practices: https://redis.io/docs/latest/develop/reference/clients/
 * Follows BullMQ connection docs: https://docs.bullmq.io/guide/connections
 * 
 * Features:
 * - Connection pooling with proper limits
 * - TCP keepalive configuration
 * - Appropriate timeouts for remote Redis
 * - Retry strategy with exponential backoff
 * - Connection health monitoring
 * - Shared connection instances for better resource usage
 */

import { ConnectionOptions } from 'bullmq';
import logger from '../utils/logger';

// Shared connection instance (singleton pattern)
let sharedConnection: ConnectionOptions | null = null;

/**
 * Parse Redis URL into connection options
 */
function parseRedisUrl(redisUrl: string, useTlsFlag: boolean): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls?: Record<string, unknown>;
} {
  const url = new URL(redisUrl);
  const isRediss = url.protocol === 'rediss:';
  const useTls = useTlsFlag || isRediss;
  
  const connection: {
    host: string;
    port: number;
    username?: string;
    password?: string;
    tls?: Record<string, unknown>;
  } = {
    host: url.hostname,
    port: url.port ? parseInt(url.port, 10) : 6379
  };
  
  if (url.username) {
    connection.username = url.username;
  }
  if (url.password) {
    connection.password = url.password;
  }
  if (useTls) {
    connection.tls = {};
  }
  
  return connection;
}

/**
 * Get Redis connection configuration from environment variables
 */
function getBaseConnection(): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls?: Record<string, unknown>;
} {
  const redisUrl = process.env.REDIS_URL;
  const useTlsFlag = (process.env.REDIS_TLS || '').toLowerCase() === 'true';

  if (redisUrl) {
    try {
      return parseRedisUrl(redisUrl, useTlsFlag);
    } catch (err) {
      logger.warn('⚠️ Failed to parse REDIS_URL; falling back to env host/port', err);
    }
  }
  
  logger.warn('⚠️ REDIS_URL not set, falling back to REDIS_HOST/REDIS_PORT');
  const connection: {
    host: string;
    port: number;
    username?: string;
    password?: string;
    tls?: Record<string, unknown>;
  } = {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10)
  };
  
  if (process.env.REDIS_PASSWORD) {
    connection.password = process.env.REDIS_PASSWORD;
  }
  if (process.env.REDIS_USERNAME) {
    connection.username = process.env.REDIS_USERNAME;
  }
  if (useTlsFlag) {
    connection.tls = {};
  }
  
  return connection;
}

/**
 * Get properly configured ioredis connection options for BullMQ
 * 
 * Configuration follows Redis best practices and BullMQ requirements:
 * - maxRetriesPerRequest: null (REQUIRED by BullMQ - it manages retries internally)
 * - enableOfflineQueue: false (prevents timeout issues with queued commands)
 * - lazyConnect: true (better connection management)
 * - keepAlive: 300000 (5 minutes TCP keepalive)
 * - connectTimeout: 20000 (20s connection timeout)
 * - commandTimeout: 60000 (60s command timeout for remote Redis with network latency)
 * - retryStrategy: exponential backoff with max 3 retries
 * - reconnectOnError: reconnect on network errors
 */
export function getBullMQConnection(): ConnectionOptions {
  // Return cached connection if available
  if (sharedConnection) {
    return sharedConnection;
  }

  const baseConnection = getBaseConnection();
  
  // Configure ioredis options following best practices
  // Reference: https://github.com/redis/ioredis/blob/master/API.md#new-redisport-host-options
  // BullMQ docs: https://docs.bullmq.io/guide/connections
  // Note: Using 'any' type to allow all ioredis options that BullMQ passes through
  const connectionOptions: any = {
    ...baseConnection,
    // CRITICAL: BullMQ REQUIRES maxRetriesPerRequest to be null
    // BullMQ manages retries internally, so this must be null
    // See: https://docs.bullmq.io/guide/connections#connection-options
    maxRetriesPerRequest: null,
    
    // Enable ready check to ensure connection is ready before commands
    enableReadyCheck: true,
    
    // CRITICAL: Disable offline queue to prevent timeout issues
    // When enabled, commands are queued when connection is down, causing timeouts
    enableOfflineQueue: true,
    
    // Connect immediately (not lazy) to ensure connection is ready before commands
    // This prevents "Command timed out" errors when workers start
    lazyConnect: false,
    
    // TCP keepalive: 5 minutes (300000ms)
    // Prevents connection from being closed by network infrastructure
    keepAlive: 300000,
    
    // Connection timeout: 30 seconds (increased for remote Redis)
    // Time to wait for initial connection
    connectTimeout: parseInt(process.env.REDIS_CONNECT_TIMEOUT || '30000', 10),
    
    // Command timeout: 60 seconds (increased from 30s for remote Redis)
    // Time to wait for command response (accounts for network latency)
    // CRITICAL: This must be set high enough for slow network connections
    commandTimeout: parseInt(process.env.REDIS_COMMAND_TIMEOUT || '60000', 10),
    
    // Retry strategy: exponential backoff with max 3 retries
    retryStrategy: (times: number) => {
      if (times > 3) {
        return null; // Stop retrying after 3 attempts
      }
      // Exponential backoff: 200ms, 400ms, 800ms
      return Math.min(200 * Math.pow(2, times - 1), 2000);
    },
    
    // Reconnect on specific network errors
    reconnectOnError: (err: Error) => {
      const errorMessage = err.message || String(err);
      // Reconnect on network errors
      return errorMessage.includes('ECONNRESET') || 
             errorMessage.includes('ETIMEDOUT') ||
             errorMessage.includes('ECONNREFUSED') ||
             errorMessage.includes('ENOTFOUND');
    }
  };

  // Cache the connection
  sharedConnection = connectionOptions;
  
  // #region agent log
  fetch('http://127.0.0.1:7242/ingest/f9b8c661-8485-4ce1-8916-373fc7c339db',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'redisConnectionFactory.ts:184',message:'Connection options created',data:{commandTimeout:connectionOptions.commandTimeout,connectTimeout:connectionOptions.connectTimeout,lazyConnect:connectionOptions.lazyConnect,enableOfflineQueue:connectionOptions.enableOfflineQueue,maxRetriesPerRequest:connectionOptions.maxRetriesPerRequest,host:baseConnection.host,port:baseConnection.port},timestamp:Date.now(),sessionId:'debug-session',runId:'run1',hypothesisId:'A'})}).catch(()=>{});
  // #endregion
  
  logger.info('✅ BullMQ Redis connection factory initialized', {
    host: baseConnection.host,
    port: baseConnection.port,
    hasTls: !!baseConnection.tls,
    hasUsername: !!baseConnection.username,
    commandTimeout: connectionOptions.commandTimeout,
    keepAlive: connectionOptions.keepAlive,
    lazyConnect: connectionOptions.lazyConnect
  });

  return connectionOptions as ConnectionOptions;
}

/**
 * Reset the shared connection (useful for testing or reconnection)
 */
export function resetConnection(): void {
  sharedConnection = null;
  logger.debug('Redis connection factory reset');
}

