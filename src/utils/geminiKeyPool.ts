/**
 * Gemini API Key Pool Manager
 * 
 * Implements intelligent key rotation with timestamp-based rate limiting
 * to avoid hitting rate limits (15 req/min per key for gemini-2.5-pro)
 * 
 * Features:
 * - Tracks individual request timestamps per key
 * - Enforces 60-second sliding window (15 requests per 60 seconds)
 * - Automatically waits for next available key if all keys are at limit
 * - Queue-based waiting: Uses first key that becomes available
 */

import logger from './logger';

interface KeyUsageStats {
  key: string;
  requestTimestamps: number[]; // Timestamps of requests in last 60 seconds
  lastUsed: Date;
}

class GeminiKeyPool {
  private keys: string[];
  private currentIndex: number = 0;
  private keyStats: Map<string, KeyUsageStats>;
  private readonly RATE_LIMIT_WINDOW: number; // Default: 60000ms (1 minute)
  private readonly MAX_REQUESTS_PER_WINDOW: number; // Default: 15 for gemini-2.5-pro

  constructor(keys: string[]) {
    if (!keys || keys.length === 0) {
      throw new Error('At least one Gemini API key is required');
    }

    this.keys = keys;
    this.keyStats = new Map();
    
    // Configurable rate limits (can be adjusted per model)
    this.RATE_LIMIT_WINDOW = parseInt(process.env.GEMINI_RATE_LIMIT_WINDOW || '60000'); // 60 seconds
    this.MAX_REQUESTS_PER_WINDOW = parseInt(process.env.GEMINI_MAX_REQUESTS_PER_MINUTE || '15'); // 15 for Pro, 1500 for Flash

    // Initialize stats for each key
    keys.forEach(key => {
      this.keyStats.set(key, {
        key,
        requestTimestamps: [],
        lastUsed: new Date(0)
      });
    });

    logger.info(`🔑 Gemini Key Pool initialized with ${keys.length} API key(s)`);
    logger.debug(`⚙️ Rate limit config: ${this.MAX_REQUESTS_PER_WINDOW} requests per ${this.RATE_LIMIT_WINDOW / 1000}s`);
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
    // Try to find a key with < 15 requests in last 60 seconds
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
        logger.warn(`⏳ All ${this.keys.length} API keys at rate limit (${this.MAX_REQUESTS_PER_WINDOW} req/min). Waiting ${Math.ceil(waitTime / 1000)}s for next available key...`);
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

// Singleton instance
let keyPoolInstance: GeminiKeyPool | null = null;

/**
 * Initialize the Gemini key pool from environment variable
 * Parses comma-separated keys from GEMINI_API_KEY
 */
export function initializeKeyPool(): GeminiKeyPool {
  if (keyPoolInstance) {
    return keyPoolInstance;
  }

  const keysString = process.env.GEMINI_API_KEY || '';
  
  if (!keysString) {
    throw new Error('GEMINI_API_KEY is required but not set in environment variables');
  }

  // Parse comma-separated keys and trim whitespace
  const keys = keysString
    .split(',')
    .map(key => key.trim())
    .filter(key => key.length > 0);

  if (keys.length === 0) {
    throw new Error('No valid Gemini API keys found in GEMINI_API_KEY');
  }

  keyPoolInstance = new GeminiKeyPool(keys);
  
  if (keys.length > 1) {
    logger.info(`✅ Gemini key rotation enabled: ${keys.length} keys with intelligent rate limit management`);
    logger.info(`📊 Effective rate limit: ${keys.length * 15} requests/minute for gemini-2.5-pro`);
    logger.info(`⏱️ Sliding window: Each key enforces 15 req/60s with automatic queuing`);
  } else {
    logger.info('ℹ️ Single Gemini API key configured with rate limit enforcement (15 req/60s)');
  }

  return keyPoolInstance;
}

/**
 * Get the key pool instance (initializes if needed)
 */
export function getKeyPool(): GeminiKeyPool {
  if (!keyPoolInstance) {
    return initializeKeyPool();
  }
  return keyPoolInstance;
}

/**
 * Reset the key pool singleton (useful for testing)
 */
export function resetKeyPool(): void {
  keyPoolInstance = null;
  logger.info('🔄 Gemini Key Pool instance reset');
}

