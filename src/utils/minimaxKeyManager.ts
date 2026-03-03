/**
 * MiniMax API Key Manager
 * 
 * Manages multiple MiniMax API keys with rate limit tracking and smart rotation.
 * MiniMax rate limits are per account/project. If using multiple keys tied to the 
 * same account, they share the same rate limit pool.
 * 
 * Usage:
 * - Set MINIMAX_API_KEYS=key1,key2,key3 (comma-separated)
 * - Or use single MINIMAX_API_KEY=key1 (backward compatible)
 */

import logger from './logger';

interface KeyStatus {
    key: string;
    keyId: string; // Last 8 chars for logging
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

class MinimaxKeyManager {
    private keys: KeyStatus[] = [];
    private currentIndex = 0;
    private readonly RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
    // Conservative defaults for MiniMax M2.5 / Text API tiers
    private readonly MAX_TOKENS_PER_MINUTE = 20000000; // 20M TPM
    private readonly MAX_REQUESTS_PER_MINUTE = 500; // 500 RPM

    constructor() {
        this.initializeKeys();
    }

    /**
     * Initialize keys from environment variables
     */
    private initializeKeys(): void {
        const multipleKeys = process.env.MINIMAX_API_KEYS;
        if (multipleKeys) {
            const keyList = multipleKeys.split(',').map(k => k.trim()).filter(k => k.length > 0);
            if (keyList.length > 0) {
                this.keys = keyList.map(key => this.createKeyStatus(key));
                logger.info(`🔑 Initialized ${this.keys.length} MiniMax API keys from MINIMAX_API_KEYS`);
                return;
            }
        }

        const singleKey = process.env.MINIMAX_API_KEY;
        if (singleKey) {
            this.keys = [this.createKeyStatus(singleKey)];
            logger.info('🔑 Initialized 1 MiniMax API key from MINIMAX_API_KEY');
        } else {
            logger.warn('⚠️ No MiniMax API keys found in environment variables');
        }
    }

    /**
     * Create a key status object
     */
    private createKeyStatus(key: string): KeyStatus {
        // Avoid out of bounds if key is very short
        const keyIdLen = Math.min(key.length, 8);
        return {
            key,
            keyId: key.substring(key.length - keyIdLen),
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
            logger.error('❌ No MiniMax API keys available');
            return null;
        }

        const availableKeys = this.keys.filter(k => this.isKeyAvailable(k));

        if (availableKeys.length === 0) {
            logger.warn('⚠️ All MiniMax keys are rate limited, using key with earliest reset time');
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
        if (!keyStatus.isAvailable) {
            return false;
        }

        const now = Date.now();
        const timeSinceLastUse = now - keyStatus.lastUsed;
        if (timeSinceLastUse > this.RATE_LIMIT_WINDOW_MS) {
            keyStatus.tokensUsedThisMinute = 0;
            keyStatus.requestsThisMinute = 0;
            keyStatus.rateLimitResetAt = undefined;
        }

        if (keyStatus.rateLimitResetAt && now < keyStatus.rateLimitResetAt) {
            return false;
        }

        if (keyStatus.tokensUsedThisMinute > this.MAX_TOKENS_PER_MINUTE * 0.8) {
            logger.debug(`⚠️ Key ${keyStatus.keyId} approaching MiniMax token limit: ${keyStatus.tokensUsedThisMinute}/${this.MAX_TOKENS_PER_MINUTE}`);
            return false;
        }

        if (keyStatus.errorCount > 5) {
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

        if (keyStatus.tokensUsedThisMinute > this.MAX_TOKENS_PER_MINUTE * 0.7) {
            logger.warn(`⚠️ Key ${keyStatus.keyId} MiniMax token usage: ${keyStatus.tokensUsedThisMinute}/${this.MAX_TOKENS_PER_MINUTE} tokens this minute`);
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

        logger.warn(`🚫 MiniMax Key ${keyStatus.keyId} rate limited, will retry after ${resetAfterSeconds || 60} seconds`);
    }

    /**
     * Record other API errors
     */
    recordError(key: string, error: Error): void {
        const keyStatus = this.findKeyStatus(key);
        if (!keyStatus) return;

        keyStatus.errorCount++;
        keyStatus.lastError = error.message;

        if (error.message?.includes('rate limit') || error.message?.includes('429') || error.message?.includes('Too Many Requests')) {
            this.recordRateLimitError(key, 60);
        }

        if (keyStatus.errorCount > 5) {
            keyStatus.isAvailable = false;
            logger.error(`❌ MiniMax Key ${keyStatus.keyId} disabled due to ${keyStatus.errorCount} errors`);
        }
    }

    private findKeyStatus(key: string): KeyStatus | undefined {
        return this.keys.find(k => k.key === key);
    }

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
let keyManagerInstance: MinimaxKeyManager | null = null;

export function getMinimaxKeyManager(): MinimaxKeyManager {
    if (!keyManagerInstance) {
        keyManagerInstance = new MinimaxKeyManager();
    }
    return keyManagerInstance;
}

export function resetMinimaxKeyManager(): void {
    keyManagerInstance = null;
}
