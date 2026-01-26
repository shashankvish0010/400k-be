/**
 * Gemini API Key Pool Manager
 * 
 * Implements intelligent key rotation with timestamp-based rate limiting
 * 
 * IMPORTANT: Gemini API rate limits are applied PER PROJECT, not per API key.
 * All API keys from the same project share the same rate limit pool.
 * This implementation distributes the project-level limit across keys.
 * 
 * Features:
 * - Tracks individual request timestamps per key
 * - Enforces 60-second sliding window
 * - Automatically calculates per-key limits based on project limits and number of keys
 * - Supports model-specific rate limits (Flash models have higher limits than Pro)
 * - Automatically waits for next available key if all keys are at limit
 * - Queue-based waiting: Uses first key that becomes available
 * 
 * Tier 1 (Paid) Rate Limits (per project):
 * - gemini-3-flash: 1,000 RPM
 * - gemini-3-flash-preview: 1,000 RPM
 * - gemini-2.5-pro: 150 RPM
 * - gemini-3-pro: 25 RPM
 */

import logger from './logger';

interface KeyUsageStats {
  key: string;
  requestTimestamps: number[]; // Timestamps of requests in last 60 seconds
  lastUsed: Date;
}

/**
 * Model-specific rate limits (Tier 1 - Paid tier)
 * These are PROJECT-LEVEL limits, not per-key limits
 */
const MODEL_RATE_LIMITS: Record<string, number> = {
  'gemini-3-flash': 1000,
  'gemini-3-flash-preview': 1000,
  'gemini-3-flash-preview-preview': 1000,
  'gemini-2.5-pro': 150,
  'gemini-2.5-pro-preview': 150,
  'gemini-3-pro': 25,
  'gemini-3-pro-preview': 25,
  // Default fallback for unknown models
  'default': 200, // Conservative default
};

class GeminiKeyPool {
  private keys: string[];
  private currentIndex: number = 0;
  private keyStats: Map<string, KeyUsageStats>;
  private readonly RATE_LIMIT_WINDOW: number; // Default: 60000ms (1 minute)
  private readonly MAX_REQUESTS_PER_WINDOW: number; // Per-key limit (calculated from project limit)
  private readonly PROJECT_RPM_LIMIT: number; // Project-level RPM limit

  constructor(keys: string[]) {
    if (!keys || keys.length === 0) {
      throw new Error('At least one Gemini API key is required');
    }

    this.keys = keys;
    this.keyStats = new Map();

    // Configurable rate limit window
    this.RATE_LIMIT_WINDOW = parseInt(process.env.GEMINI_RATE_LIMIT_WINDOW || '60000'); // 60 seconds

    // Get project-level RPM limit from env, or use default based on model
    // If GEMINI_PROJECT_RPM_LIMIT is set, use it; otherwise calculate from model
    const envProjectLimit = process.env.GEMINI_PROJECT_RPM_LIMIT
      ? parseInt(process.env.GEMINI_PROJECT_RPM_LIMIT)
      : null;

    // Get model-specific limit if available
    const defaultModel = process.env.GEMINI_MODEL || 'gemini-3-flash';
    const modelLimit = MODEL_RATE_LIMITS[defaultModel] || MODEL_RATE_LIMITS['default'];

    // Use explicit project limit if set, otherwise use model-specific limit
    this.PROJECT_RPM_LIMIT = envProjectLimit || modelLimit;

    // Calculate per-key limit: divide project limit by number of keys
    // This ensures we don't exceed the project-level limit
    // Add 10% headroom for safety
    const perKeyLimit = Math.floor((this.PROJECT_RPM_LIMIT / keys.length) * 0.9);

    // Allow override via env var, but default to calculated value
    this.MAX_REQUESTS_PER_WINDOW = parseInt(
      process.env.GEMINI_MAX_REQUESTS_PER_MINUTE ||
      perKeyLimit.toString()
    );

    // Initialize stats for each key
    keys.forEach(key => {
      this.keyStats.set(key, {
        key,
        requestTimestamps: [],
        lastUsed: new Date(0)
      });
    });

    logger.info(`🔑 Gemini Key Pool initialized with ${keys.length} API key(s)`);
    logger.info(`📊 Rate limit config: ${this.MAX_REQUESTS_PER_WINDOW} RPM per key (${this.PROJECT_RPM_LIMIT} RPM project limit ÷ ${keys.length} keys)`);
    logger.debug(`⚙️ Effective project limit: ${this.PROJECT_RPM_LIMIT} RPM, Per-key limit: ${this.MAX_REQUESTS_PER_WINDOW} RPM`);
  }

  /**
   * Clean up old timestamps outside the 60-second window
   * Returns number of requests in the last 60 seconds
   */
  private getRecentRequestCount(key: string, now: number): number {
    const stats = this.keyStats.get(key)!;
    const cutoffTime = now - this.RATE_LIMIT_WINDOW;

    // Filter out timestamps older than 60 seconds
    stats.requestTimestamps = stats.requestTimestamps.filter(ts => ts > cutoffTime);

    return stats.requestTimestamps.length;
  }

  /**
   * Find the next available key (synchronous, may return null if all keys are at limit)
   * Returns { key, requestCount } or { key: null, nextAvailableTime } if all keys are at limit
   */
  private findAvailableKey(now: number): { key: string | null; requestCount?: number; nextAvailableTime?: number } {
    // Try to find a key with requests below the per-key limit
    for (let i = 0; i < this.keys.length; i++) {
      const keyIndex = (this.currentIndex + i) % this.keys.length;
      const key = this.keys[keyIndex];
      const recentCount = this.getRecentRequestCount(key, now);

      if (recentCount < this.MAX_REQUESTS_PER_WINDOW) {
        // Found an available key, update index for next round-robin
        this.currentIndex = (keyIndex + 1) % this.keys.length;
        return { key, requestCount: recentCount };
      }
    }

    // All keys are at limit - calculate when the next key becomes available
    let earliestAvailableTime = Infinity;
    let earliestKey: string | null = null;

    for (const key of this.keys) {
      const stats = this.keyStats.get(key)!;
      if (stats.requestTimestamps.length > 0) {
        // The oldest request timestamp + 60 seconds = when this key becomes available
        const oldestTimestamp = Math.min(...stats.requestTimestamps);
        const availableAt = oldestTimestamp + this.RATE_LIMIT_WINDOW;

        if (availableAt < earliestAvailableTime) {
          earliestAvailableTime = availableAt;
          earliestKey = key;
        }
      }
    }

    return { key: null, nextAvailableTime: earliestAvailableTime };
  }

  /**
   * Record a request for a key
   */
  private recordRequest(key: string, timestamp: number): void {
    const stats = this.keyStats.get(key)!;
    stats.requestTimestamps.push(timestamp);
    stats.lastUsed = new Date(timestamp);
  }

  /**
   * Get next available API key (ASYNC - will wait if all keys are at limit)
   * This is the main method to use - it implements intelligent waiting
   */
  async getKeyWithWait(): Promise<string> {
    let waitLogged = false;

    while (true) {
      const now = Date.now();
      const result = this.findAvailableKey(now);

      if (result.key) {
        // Found an available key
        this.recordRequest(result.key, now);

        const stats = this.keyStats.get(result.key)!;
        logger.debug(`🔑 Selected API key ${this.maskKey(result.key)} (${stats.requestTimestamps.length}/${this.MAX_REQUESTS_PER_WINDOW} requests in last 60s, rotating to index ${this.currentIndex} for next call)`);

        return result.key;
      }

      // All keys are at limit - calculate wait time
      const waitUntil = result.nextAvailableTime!;
      const waitTime = Math.max(0, waitUntil - now);

      if (!waitLogged) {
        logger.warn(`⏳ All ${this.keys.length} API keys at per-key rate limit (${this.MAX_REQUESTS_PER_WINDOW} RPM/key, ${this.PROJECT_RPM_LIMIT} RPM project limit). Waiting ${Math.ceil(waitTime / 1000)}s for next available key...`);
        waitLogged = true;
      }

      // Wait for the oldest request to expire (plus small buffer)
      await new Promise(resolve => setTimeout(resolve, waitTime + 100));

      // Loop will check again after waiting
    }
  }

  /**
   * Get next available API key (SYNC - legacy method, may fail if all keys are at limit)
   * @deprecated Use getKeyWithWait() instead for production use
   */
  getNextKey(): string {
    const now = Date.now();
    const result = this.findAvailableKey(now);

    if (result.key) {
      this.recordRequest(result.key, now);

      const stats = this.keyStats.get(result.key)!;
      logger.debug(`🔑 Selected API key ${this.maskKey(result.key)} (${stats.requestTimestamps.length}/${this.MAX_REQUESTS_PER_WINDOW} requests in last 60s, rotating to index ${this.currentIndex} for next call)`);

      return result.key;
    }

    // All keys are at limit - throw error (legacy behavior)
    const waitTime = Math.max(0, result.nextAvailableTime! - now);
    throw new Error(`All ${this.keys.length} Gemini API keys are at rate limit. Please wait ${Math.ceil(waitTime / 1000)} seconds or use getKeyWithWait() instead.`);
  }

  /**
   * Get key with lowest current usage (ASYNC - will wait if all keys are at limit)
   * Useful for retry scenarios where you want to avoid the key that just failed
   */
  async getLeastUsedKeyWithWait(): Promise<string> {
    while (true) {
      const now = Date.now();
      let bestKey = this.keys[0];
      let lowestCount = Infinity;

      // Find key with fewest recent requests
      for (const key of this.keys) {
        const recentCount = this.getRecentRequestCount(key, now);

        if (recentCount < lowestCount) {
          lowestCount = recentCount;
          bestKey = key;
        }
      }

      // Check if the best key is available
      if (lowestCount < this.MAX_REQUESTS_PER_WINDOW) {
        this.recordRequest(bestKey, now);

        const stats = this.keyStats.get(bestKey)!;
        logger.debug(`🔑 Selected least-used API key ${this.maskKey(bestKey)} (${stats.requestTimestamps.length}/${this.MAX_REQUESTS_PER_WINDOW} requests in last 60s)`);

        return bestKey;
      }

      // All keys at limit - wait for the oldest request to expire
      const result = this.findAvailableKey(now);
      const waitTime = Math.max(0, result.nextAvailableTime! - now);

      logger.warn(`⏳ All keys at limit. Waiting ${Math.ceil(waitTime / 1000)}s for least-used key...`);
      await new Promise(resolve => setTimeout(resolve, waitTime + 100));
    }
  }

  /**
   * Get usage statistics for all keys (with masked keys)
   */
  getStats(): Array<{ key: string; requestCount: number; lastUsed: Date; oldestRequest?: Date }> {
    const now = Date.now();

    return Array.from(this.keyStats.values()).map(stats => {
      // Clean up old timestamps
      this.getRecentRequestCount(stats.key, now);

      const oldestTimestamp = stats.requestTimestamps.length > 0
        ? Math.min(...stats.requestTimestamps)
        : null;

      return {
        key: this.maskKey(stats.key),
        requestCount: stats.requestTimestamps.length,
        lastUsed: stats.lastUsed,
        ...(oldestTimestamp && { oldestRequest: new Date(oldestTimestamp) })
      };
    });
  }

  /**
   * Get detailed stats for monitoring (includes next available time)
   */
  getDetailedStats(): Array<{ key: string; requestCount: number; availableIn: number; isAvailable: boolean }> {
    const now = Date.now();

    return Array.from(this.keyStats.values()).map(stats => {
      const recentCount = this.getRecentRequestCount(stats.key, now);
      const isAvailable = recentCount < this.MAX_REQUESTS_PER_WINDOW;

      let availableIn = 0;
      if (!isAvailable && stats.requestTimestamps.length > 0) {
        const oldestTimestamp = Math.min(...stats.requestTimestamps);
        availableIn = Math.max(0, (oldestTimestamp + this.RATE_LIMIT_WINDOW) - now);
      }

      return {
        key: this.maskKey(stats.key),
        requestCount: recentCount,
        availableIn: Math.ceil(availableIn / 1000), // in seconds
        isAvailable
      };
    });
  }

  /**
   * Get total number of keys in the pool
   */
  getKeyCount(): number {
    return this.keys.length;
  }

  /**
   * Get rate limit configuration
   */
  getRateLimitConfig(): { projectLimit: number; perKeyLimit: number; windowMs: number } {
    return {
      projectLimit: this.PROJECT_RPM_LIMIT,
      perKeyLimit: this.MAX_REQUESTS_PER_WINDOW,
      windowMs: this.RATE_LIMIT_WINDOW
    };
  }

  /**
   * Mask API key for logging (show only first 8 and last 4 characters)
   */
  private maskKey(key: string): string {
    if (key.length < 12) return '***';
    return `${key.substring(0, 8)}...${key.substring(key.length - 4)}`;
  }

  /**
   * Reset all stats (useful for testing)
   */
  reset(): void {
    this.currentIndex = 0;
    this.keys.forEach(key => {
      this.keyStats.set(key, {
        key,
        requestTimestamps: [],
        lastUsed: new Date(0)
      });
    });
    logger.info('🔄 Gemini Key Pool stats reset');
  }
}

// Registry of key pools by name
const poolRegistry = new Map<string, GeminiKeyPool>();

// Legacy singletons (mapped to 'default' and 'backup')
let primaryKeyPoolInstance: GeminiKeyPool | null = null;
let backupKeyPoolInstance: GeminiKeyPool | null = null;
let currentCluster: 'primary' | 'backup' = 'primary';

/**
 * Initialize all defined key pools from environment variables
 */
export function initializeKeyPools(): void {
  // 1. Initialize Default Pool (GEMINI_API_KEY)
  const defaultKeys = parseKeysFromEnv('GEMINI_API_KEY');
  if (defaultKeys.length > 0) {
    const pool = new GeminiKeyPool(defaultKeys);
    poolRegistry.set('default', pool);
    primaryKeyPoolInstance = pool; // For backward compatibility
    logger.info(`✅ Default Gemini pool initialized with ${defaultKeys.length} keys`);
  }

  // 2. Initialize Backup Pool (GEMINI_API_KEY_BACKUP)
  const backupKeys = parseKeysFromEnv('GEMINI_API_KEY_BACKUP');
  if (backupKeys.length > 0) {
    const pool = new GeminiKeyPool(backupKeys);
    poolRegistry.set('backup', pool);
    backupKeyPoolInstance = pool; // For backward compatibility
    logger.info(`✅ Backup Gemini pool initialized with ${backupKeys.length} keys`);
  }

  // 3. Initialize Slave Pools (SLAVE_API_POOL_1 to 5)
  for (let i = 1; i <= 2; i++) {
    const poolName = `slave_pool_${i}`;
    const envVar = `SLAVE_API_POOL_${i}`;
    const keys = parseKeysFromEnv(envVar);

    if (keys.length > 0) {
      poolRegistry.set(poolName, new GeminiKeyPool(keys));
      logger.info(`✅ ${poolName} initialized with ${keys.length} keys from ${envVar}`);
    }
  }

  // 4. Initialize Master Pool (MASTER_API_KEY_POOL)
  const masterKeys = parseKeysFromEnv('MASTER_API_KEY_POOL');
  if (masterKeys.length > 0) {
    poolRegistry.set('master_pool', new GeminiKeyPool(masterKeys));
    logger.info(`✅ Master pool initialized with ${masterKeys.length} keys`);
  } else if (defaultKeys.length > 0) {
    // Fallback to default if no specific master pool
    poolRegistry.set('master_pool', poolRegistry.get('default')!);
    logger.info(`ℹ️ Master pool using default keys (no MASTER_API_KEY_POOL set)`);
  }
}

/**
 * Helper to parse comma-separated keys from env var
 */
function parseKeysFromEnv(envVarName: string): string[] {
  const keysString = process.env[envVarName] || '';
  return keysString
    .split(',')
    .map(key => key.trim())
    .filter(key => key.length > 0);
}

/**
 * Initialize the Gemini key pool (Legacy Wrapper)
 * Ensures pools are initialized
 */
export function initializeKeyPool(): GeminiKeyPool {
  if (poolRegistry.size === 0) {
    initializeKeyPools();
  }

  const defaultPool = poolRegistry.get('default');
  if (!defaultPool) {
    // Try to re-initialize or throw
    const keys = parseKeysFromEnv('GEMINI_API_KEY');
    if (keys.length === 0) {
      throw new Error('GEMINI_API_KEY is required but not set/valid in environment variables');
    }
    const pool = new GeminiKeyPool(keys);
    poolRegistry.set('default', pool);
    primaryKeyPoolInstance = pool;
    return pool;
  }
  return defaultPool;
}

/**
 * Get a specific key pool instance
 * @param poolName Optional pool name (default: 'default')
 */
export function getKeyPool(poolName: string = 'default'): GeminiKeyPool {
  // Ensure initialized
  if (poolRegistry.size === 0) {
    initializeKeyPools();
  }

  // Handle backup failover logic for 'default' request
  if (poolName === 'default' && currentCluster === 'backup' && backupKeyPoolInstance) {
    return backupKeyPoolInstance;
  }

  // Retrieve requested pool
  const pool = poolRegistry.get(poolName);

  if (!pool) {
    // Fallback chain
    if (poolName.startsWith('slave_pool_')) {
      // If specific slave pool missing, fallback to default
      logger.warn(`⚠️ Requested pool '${poolName}' not found, falling back to default`);
      return getKeyPool('default');
    }
    if (poolName === 'master_pool') {
      return getKeyPool('default');
    }

    // Last resort
    const defaultPool = poolRegistry.get('default');
    if (!defaultPool) {
      throw new Error(`Key pool '${poolName}' not found and no default pool available`);
    }
    return defaultPool;
  }

  return pool;
}

/**
 * Switch to backup cluster (called on 503 errors or timeouts)
 */
export function switchToBackupCluster(): boolean {
  if (backupKeyPoolInstance && currentCluster === 'primary') {
    currentCluster = 'backup';
    logger.warn('🔄 Switched to backup Gemini cluster due to primary cluster issues');
    return true;
  }
  return false;
}

/**
 * Switch back to primary cluster (called when primary recovers)
 */
export function switchToPrimaryCluster(): boolean {
  if (currentCluster === 'backup') {
    currentCluster = 'primary';
    logger.info('✅ Switched back to primary Gemini cluster');
    return true;
  }
  return false;
}

/**
 * Get current cluster name
 */
export function getCurrentCluster(): 'primary' | 'backup' {
  return currentCluster;
}

/**
 * Check if backup cluster is available
 */
export function hasBackupCluster(): boolean {
  return backupKeyPoolInstance !== null;
}

/**
 * Reset the key pool singleton (useful for testing)
 */
export function resetKeyPool(): void {
  poolRegistry.clear();
  primaryKeyPoolInstance = null;
  backupKeyPoolInstance = null;
  currentCluster = 'primary';
  logger.info('🔄 Gemini Key Pool instances reset');
}

