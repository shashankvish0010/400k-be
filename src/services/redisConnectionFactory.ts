/**
 * Redis Connection Factory
 *
 * Provides properly configured ioredis connection instances for BullMQ.
 * Built for cloud-hosted Redis (RedisLabs, Upstash, ElastiCache) where:
 *   - TCP connections are silently dropped by load balancers after ~60-120s of idle
 *   - Network latency can be 10-50ms per command
 *   - Transient disconnects (ECONNRESET, ETIMEDOUT) are common
 *
 * Enterprise SaaS practices implemented:
 *  1. Aggressive TCP keep-alive (10s) to survive cloud LB idle timeouts
 *  2. Disabled offline queue → fail-fast instead of accumulating timed-out cmds
 *  3. Jittered exponential backoff retry strategy (prevents thundering herd)
 *  4. maxRetriesPerRequest: null → required by BullMQ, it owns retry logic
 *  5. reconnectOnError covers all transient network error codes
 *  6. Separate factory function so each caller (Queue, Worker, QueueEvents)
 *     can get a fresh ioredis-compatible config without sharing socket state
 *
 * References:
 *  - https://docs.bullmq.io/guide/connections
 *  - https://github.com/redis/ioredis/blob/master/API.md
 *  - https://redis.io/docs/latest/develop/reference/clients/
 */

import { ConnectionOptions } from 'bullmq';
import logger from '../utils/logger';

// ─── Singleton cache ──────────────────────────────────────────────────────────
// We cache a single config object (not a socket). BullMQ creates its own
// ioredis instances internally – we just hand it the options bag.
let sharedConnection: ConnectionOptions | null = null;

// ─── URL parser ───────────────────────────────────────────────────────────────
function parseRedisUrl(
  redisUrl: string,
  useTlsFlag: boolean
): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls?: Record<string, unknown>;
} {
  const url = new URL(redisUrl);
  const useTls = useTlsFlag || url.protocol === 'rediss:';

  const conn: {
    host: string;
    port: number;
    username?: string;
    password?: string;
    tls?: Record<string, unknown>;
  } = {
    host: url.hostname,
    port: url.port ? parseInt(url.port, 10) : 6379
  };

  if (url.username) conn.username = decodeURIComponent(url.username);
  if (url.password) conn.password = decodeURIComponent(url.password);
  if (useTls) conn.tls = {};

  return conn;
}

// ─── Base connection from env ─────────────────────────────────────────────────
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
  const conn: {
    host: string;
    port: number;
    username?: string;
    password?: string;
    tls?: Record<string, unknown>;
  } = {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10)
  };

  if (process.env.REDIS_PASSWORD) conn.password = process.env.REDIS_PASSWORD;
  if (process.env.REDIS_USERNAME) conn.username = process.env.REDIS_USERNAME;
  if (useTlsFlag) conn.tls = {};

  return conn;
}

// ─── Jitter helper ───────────────────────────────────────────────────────────
/**
 * Add ±25% random jitter to a delay to prevent thundering-herd reconnect storms
 * when many workers reconnect at the same time after an outage.
 */
function withJitter(delayMs: number): number {
  const jitter = delayMs * 0.25 * (Math.random() * 2 - 1); // ±25%
  return Math.round(delayMs + jitter);
}

// ─── Main factory ─────────────────────────────────────────────────────────────
/**
 * Returns ioredis-compatible connection options for BullMQ.
 *
 * Cloud Redis connection settings:
 *
 *  keepAlive: 10 000 ms (10 s)
 *    AWS/GCP/Azure load balancers silently kill TCP connections idle for
 *    60-120 s. A 10-second TCP keepalive packet ensures the connection is
 *    never considered idle by the LB, preventing silent drops that cause
 *    "Command timed out" errors.
 *
 *  enableOfflineQueue: false
 *    When a disconnect occurs, disabling the queue makes ioredis immediately
 *    reject pending commands instead of buffering them. This surfaces
 *    failures early so BullMQ can retry via its own mechanism, rather than
 *    accumulating commands that all time out at once.
 *
 *  maxRetriesPerRequest: null
 *    REQUIRED by BullMQ. BullMQ owns job-level retry logic; ioredis must
 *    not interfere by retrying individual commands.
 *
 *  retryStrategy: jittered exponential backoff, max 8 retries
 *    Reconnects with delays of ~200ms → ~400ms → ~800ms … up to ~20s,
 *    with ±25% jitter to spread reconnect storms across time.
 *
 *  commandTimeout: 60 000 ms (60 s, env-overridable)
 *    Time to wait for a Redis command response. 60 s is generous for cloud
 *    Redis latency (typically <50ms, but ~100ms+ for cross-region) while still catching genuine stalls.
 *
 *  connectTimeout: 20 000 ms (20 s, env-overridable)
 *    Time allowed to establish the TCP connection on startup.
 */
export function getBullMQConnection(): ConnectionOptions {
  if (sharedConnection) {
    return sharedConnection;
  }

  const baseConnection = getBaseConnection();

  const connectionOptions: any = {
    ...baseConnection,

    // ── BullMQ requirement ───────────────────────────────────────────────────
    // null → BullMQ manages retries; ioredis must not retry commands itself
    maxRetriesPerRequest: null,

    // ── Stability ────────────────────────────────────────────────────────────
    // Verify connection is ready before accepting commands
    enableReadyCheck: true,

    // ── Fail-fast (prevents "Command timed out" accumulation) ────────────────
    // Reject commands immediately when disconnected; don't queue them.
    // This is the #1 fix for bulk "Command timed out" storms.
    enableOfflineQueue: false,

    // ── TCP keep-alive (prevents silent drops by cloud LBs) ─────────────────
    // Send a TCP keepalive packet every 10 seconds.
    // AWS ELB / RedisLabs idle timeout is typically 60-120s; 10s is safe.
    keepAlive: parseInt(process.env.REDIS_KEEP_ALIVE_MS || '10000', 10),

    // ── Lazy connect: MUST be false for BullMQ workers ───────────────────────
    // With lazyConnect: true, ioredis does NOT auto-reconnect after a disconnect.
    // BullMQ's waitForJob (BZPOPMIN blocking command) would then loop endlessly
    // with "Stream isn't writeable and enableOfflineQueue options is false".
    // lazyConnect: false ensures ioredis reconnects automatically via retryStrategy.
    lazyConnect: false,

    // ── Timeouts ─────────────────────────────────────────────────────────────
    connectTimeout: parseInt(process.env.REDIS_CONNECT_TIMEOUT || '20000', 10),
    commandTimeout: parseInt(process.env.REDIS_COMMAND_TIMEOUT || '60000', 10),

    // ── Retry strategy: jittered exponential backoff ─────────────────────────
    // Covers transient disconnects. Max 8 retries → ~80s total window.
    // After that, BullMQ itself handles job-level retries.
    retryStrategy: (times: number): number | null => {
      const MAX_RETRIES = parseInt(process.env.REDIS_MAX_RETRIES || '8', 10);
      if (times > MAX_RETRIES) {
        logger.error(`❌ Redis connection failed after ${MAX_RETRIES} retries. Giving up.`, {
          host: baseConnection.host,
          port: baseConnection.port
        });
        return null; // Stop retrying → ioredis emits 'error'
      }
      // Exponential backoff: 200ms, 400ms, 800ms … capped at 20s, with jitter
      const baseDelay = Math.min(200 * Math.pow(2, times - 1), 20000);
      const delay = withJitter(baseDelay);
      logger.warn(`⚠️ Redis reconnect attempt ${times}/${MAX_RETRIES} in ${delay}ms`, {
        host: baseConnection.host,
        port: baseConnection.port
      });
      return delay;
    },

    // ── Reconnect on transient network errors ────────────────────────────────
    // These are all transient; they indicate a broken socket, not a logic error.
    reconnectOnError: (err: Error): boolean => {
      const msg = err.message || String(err);
      const shouldReconnect =
        msg.includes('ECONNRESET') ||
        msg.includes('ETIMEDOUT') ||
        msg.includes('ECONNREFUSED') ||
        msg.includes('ENOTFOUND') ||
        msg.includes('EPIPE') ||
        msg.includes('Command timed out');
      if (shouldReconnect) {
        logger.warn('⚠️ Redis transient error – triggering reconnect:', {
          error: msg.substring(0, 200)
        });
      }
      return shouldReconnect;
    }
  };

  // Cache the options bag (not a socket – BullMQ manages sockets internally)
  sharedConnection = connectionOptions;

  logger.info('✅ BullMQ Redis connection factory initialised', {
    host: baseConnection.host,
    port: baseConnection.port,
    hasTls: !!baseConnection.tls,
    hasUsername: !!baseConnection.username,
    keepAliveMs: connectionOptions.keepAlive,
    commandTimeoutMs: connectionOptions.commandTimeout,
    connectTimeoutMs: connectionOptions.connectTimeout,
    enableOfflineQueue: connectionOptions.enableOfflineQueue,
    lazyConnect: connectionOptions.lazyConnect
  });

  return connectionOptions as ConnectionOptions;
}

/**
 * Reset the shared connection options cache.
 * Call this when you want the next getBullMQConnection() call to re-read env vars
 * (useful in tests or after a config change).
 */
export function resetConnection(): void {
  sharedConnection = null;
  logger.debug('🔄 Redis connection factory cache cleared');
}
