/**
 * Claude API Key Manager
 * 
 * Manages multiple Claude API keys with rate limit tracking and smart rotation
 * 
 * IMPORTANT: Claude rate limits are per ORGANIZATION, not per API key.
 * Multiple keys from the same organization share the same rate limit.
 * To increase throughput, you need keys from DIFFERENT organizations.
 * 
 * Usage:
 * - Set CLAUDE_API_KEYS=key1,key2,key3 (comma-separated)
 * - Or use single CLAUDE_API_KEY=key1 (backward compatible)
 */

import logger from './logger';

interface KeyStatus {
  key: string;
  keyId: string; // Last 8 chars for logging
  organizationId?: string;
  isAvailable: boolean;
  lastUsed: number;
  lastError?: string;
  errorCount: number;
  rateLimitResetAt?: number; // Timestamp when rate limit resets
  tokensUsedThisMinute: number;
  requestsThisMinute: number;
  totalRequests: number;
  totalTokens: number;
}

class ClaudeKeyManager {
  private keys: KeyStatus[] = [];
  private currentIndex = 0;
  private readonly RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
  private readonly MAX_TOKENS_PER_MINUTE = 30000; // Claude's default rate limit
  private readonly MAX_REQUESTS_PER_MINUTE = 50; // Typical Claude limit

  constructor() {
    this.initializeKeys();
  }

  /**
   * Initialize keys from environment variables
   */
  private initializeKeys(): void {
    // Support multiple keys: CLAUDE_API_KEYS=key1,key2,key3
    const multipleKeys = process.env.CLAUDE_API_KEYS;
    if (multipleKeys) {
      const keyList = multipleKeys.split(',').map(k => k.trim()).filter(k => k.length > 0);
      if (keyList.length > 0) {
        this.keys = keyList.map(key => this.createKeyStatus(key));
        logger.info(`🔑 Initialized ${this.keys.length} Claude API keys from CLAUDE_API_KEYS`);
        return;
      }
    }

    // Fallback to single key: CLAUDE_API_KEY=key1
    const singleKey = process.env.CLAUDE_API_KEY;
    if (singleKey) {
      this.keys = [this.createKeyStatus(singleKey)];
      logger.info('🔑 Initialized 1 Claude API key from CLAUDE_API_KEY');
    } else {
      logger.warn('⚠️ No Claude API keys found in environment variables');
    }
  }

  /**
   * Create a key status object
   */
  private createKeyStatus(key: string): KeyStatus {
    return {
      key,
      keyId: key.substring(key.length - 8), // Last 8 chars for logging
      isAvailable: true,
      lastUsed: 0,
      errorCount: 0,
      tokensUsedThisMinute: 0,
      requestsThisMinute: 0,
      totalRequests: 0,
      totalTokens: 0
    };
  }

  /**
   * Get the next available API key using round-robin with availability check
   */
  getNextKey(): string | null {
    if (this.keys.length === 0) {
      logger.error('❌ No Claude API keys available');
      return null;
    }

    // Filter available keys (not rate limited, no recent errors)
    const availableKeys = this.keys.filter(k => this.isKeyAvailable(k));
    
    if (availableKeys.length === 0) {
      // All keys are rate limited - use the one with earliest reset time
      logger.warn('⚠️ All keys are rate limited, using key with earliest reset time');
      const sortedByReset = [...this.keys].sort((a, b) => {
        const resetA = a.rateLimitResetAt || 0;
        const resetB = b.rateLimitResetAt || 0;
        return resetA - resetB;
      });
      const selectedKey = sortedByReset[0];
      selectedKey.lastUsed = Date.now();
      selectedKey.requestsThisMinute++;
      return selectedKey.key;
    }

    // Round-robin through available keys
    let attempts = 0;
    while (attempts < availableKeys.length) {
      const keyStatus = availableKeys[this.currentIndex % availableKeys.length];
      this.currentIndex = (this.currentIndex + 1) % availableKeys.length;
      
      if (this.isKeyAvailable(keyStatus)) {
        keyStatus.lastUsed = Date.now();
        keyStatus.requestsThisMinute++;
        keyStatus.totalRequests++;
        return keyStatus.key;
      }
      attempts++;
    }

    // Fallback: return first key
    const firstKey = this.keys[0];
    firstKey.lastUsed = Date.now();
    firstKey.requestsThisMinute++;
    firstKey.totalRequests++;
    return firstKey.key;
  }

  /**
   * Check if a key is available (not rate limited, no recent critical errors)
   */
  private isKeyAvailable(keyStatus: KeyStatus): boolean {
    // Check if key is marked as unavailable
    if (!keyStatus.isAvailable) {
      return false;
    }

    // Check if rate limit window has passed (reset counters)
    const now = Date.now();
    const timeSinceLastUse = now - keyStatus.lastUsed;
    if (timeSinceLastUse > this.RATE_LIMIT_WINDOW_MS) {
      // Reset minute-based counters
      keyStatus.tokensUsedThisMinute = 0;
      keyStatus.requestsThisMinute = 0;
      keyStatus.rateLimitResetAt = undefined;
    }

    // Check if rate limited
    if (keyStatus.rateLimitResetAt && now < keyStatus.rateLimitResetAt) {
      return false; // Still rate limited
    }

    // Check if approaching token limit (80% threshold for safety)
    if (keyStatus.tokensUsedThisMinute > this.MAX_TOKENS_PER_MINUTE * 0.8) {
      logger.debug(`⚠️ Key ${keyStatus.keyId} approaching token limit: ${keyStatus.tokensUsedThisMinute}/${this.MAX_TOKENS_PER_MINUTE}`);
      return false;
    }

    // Check if too many errors (temporary disable)
    if (keyStatus.errorCount > 5) {
      // Reset error count after 5 minutes
      if (timeSinceLastUse > 5 * 60 * 1000) {
        keyStatus.errorCount = 0;
        keyStatus.isAvailable = true;
      } else {
        return false;
      }
    }

    return true;
  }

  /**
   * Record successful API call with token usage
   */
  recordSuccess(key: string, inputTokens: number, outputTokens: number): void {
    const keyStatus = this.findKeyStatus(key);
    if (!keyStatus) return;

    const totalTokens = inputTokens + outputTokens;
    keyStatus.tokensUsedThisMinute += totalTokens;
    keyStatus.totalTokens += totalTokens;
    keyStatus.errorCount = 0; // Reset error count on success
    keyStatus.isAvailable = true;

    // Log if approaching limit
    if (keyStatus.tokensUsedThisMinute > this.MAX_TOKENS_PER_MINUTE * 0.7) {
      logger.warn(`⚠️ Key ${keyStatus.keyId} token usage: ${keyStatus.tokensUsedThisMinute}/${this.MAX_TOKENS_PER_MINUTE} tokens this minute`);
    }
  }

  /**
   * Record rate limit error and set reset time
   */
  recordRateLimitError(key: string, resetAfterSeconds?: number): void {
    const keyStatus = this.findKeyStatus(key);
    if (!keyStatus) return;

    keyStatus.isAvailable = false;
    keyStatus.errorCount++;
    const resetMs = (resetAfterSeconds || 60) * 1000;
    keyStatus.rateLimitResetAt = Date.now() + resetMs;

    logger.warn(`🚫 Key ${keyStatus.keyId} rate limited, will retry after ${resetAfterSeconds || 60} seconds`);
  }

  /**
   * Record other API errors
   */
  recordError(key: string, error: Error): void {
    const keyStatus = this.findKeyStatus(key);
    if (!keyStatus) return;

    keyStatus.errorCount++;
    keyStatus.lastError = error.message;

    // Check if it's a rate limit error
    if (error.message?.includes('rate limit') || error.message?.includes('429')) {
      this.recordRateLimitError(key, 60);
    }

    // Temporarily disable key if too many errors
    if (keyStatus.errorCount > 5) {
      keyStatus.isAvailable = false;
      logger.error(`❌ Key ${keyStatus.keyId} disabled due to ${keyStatus.errorCount} errors`);
    }
  }

  /**
   * Find key status by key value
   */
  private findKeyStatus(key: string): KeyStatus | undefined {
    return this.keys.find(k => k.key === key);
  }

  /**
   * Get status of all keys (for monitoring/debugging)
   */
  getStatus(): Array<{
    keyId: string;
    isAvailable: boolean;
    tokensUsedThisMinute: number;
    requestsThisMinute: number;
    totalRequests: number;
    totalTokens: number;
    rateLimitResetAt?: number;
    errorCount: number;
  }> {
    return this.keys.map(k => ({
      keyId: k.keyId,
      isAvailable: this.isKeyAvailable(k),
      tokensUsedThisMinute: k.tokensUsedThisMinute,
      requestsThisMinute: k.requestsThisMinute,
      totalRequests: k.totalRequests,
      totalTokens: k.totalTokens,
      rateLimitResetAt: k.rateLimitResetAt,
      errorCount: k.errorCount
    }));
  }

  /**
   * Get summary statistics
   */
  getStats(): {
    totalKeys: number;
    availableKeys: number;
    totalRequests: number;
    totalTokens: number;
    averageTokensPerKey: number;
  } {
    const availableKeys = this.keys.filter(k => this.isKeyAvailable(k)).length;
    const totalRequests = this.keys.reduce((sum, k) => sum + k.totalRequests, 0);
    const totalTokens = this.keys.reduce((sum, k) => sum + k.totalTokens, 0);
    const averageTokensPerKey = this.keys.length > 0 ? totalTokens / this.keys.length : 0;

    return {
      totalKeys: this.keys.length,
      availableKeys,
      totalRequests,
      totalTokens,
      averageTokensPerKey
    };
  }
}

// Singleton instance
let keyManagerInstance: ClaudeKeyManager | null = null;

/**
 * Get the singleton key manager instance
 */
export function getClaudeKeyManager(): ClaudeKeyManager {
  if (!keyManagerInstance) {
    keyManagerInstance = new ClaudeKeyManager();
  }
  return keyManagerInstance;
}

/**
 * Reset the key manager (useful for testing)
 */
export function resetClaudeKeyManager(): void {
  keyManagerInstance = null;
}










