/**
 * Gemini Thinking Level Configuration Helper
 * 
 * Centralizes the logic for determining the thinking level for Gemini models.
 * Supports:
 * 1. Internal fail-safe override (minimal thinking for retries)
 * 2. Per-request options override
 * 3. Environment variable configuration (GEMINI_THINKING_LEVEL)
 * 4. Default behavior (High thinking = omitted config)
 */

import logger from './logger';

export type ThinkingLevel = 'minimal' | 'low' | 'high';

export interface ThinkingConfig {
    thinkingLevel?: ThinkingLevel;
    includeThoughts?: boolean;
}

/**
 * Get the thinking configuration for Gemini API
 * 
 * @param optionsThinkingLevel - Level requested in ChatRequestOptions
 * @param useMinimalThinking - Internal flag for fail-safe retries (forces 'minimal')
 * @returns Object containining thinkingConfig or empty object
 */
export function getGeminiThinkingConfig(
    optionsThinkingLevel?: string,
    useMinimalThinking: boolean = false
): { thinkingConfig?: ThinkingConfig } {

    // 1. Internal Fail-Safe Override (Highest Priority)
    if (useMinimalThinking) {
        logger.info(`⚡ Gemini: Overriding thinking level to "minimal" due to retry/fail-safe.`);
        return {
            thinkingConfig: {
                thinkingLevel: 'minimal'
            }
        };
    }

    // 2. Determine effective level
    // Priority: Options -> Env Var -> Default ('high')
    let level = optionsThinkingLevel;

    if (!level) {
        level = process.env.GEMINI_THINKING_LEVEL;
    }

    // Default to 'high' if nothing specified
    if (!level) {
        level = 'high';
    }

    const normalizedLevel = level.toLowerCase();

    // Validate level
    if (!['minimal', 'low', 'high'].includes(normalizedLevel)) {
        logger.warn(`⚠️ Invalid thinking level "${level}" provided. Defaulting to "high".`);
        return {}; // Treat as high (default)
    }

    // 3. User Rule: "if high is chosen we don't pass anything to thinking level"
    if (normalizedLevel === 'high') {
        logger.debug(`⚡ Gemini: Using default "high" thinking level (config omitted).`);
        return {};
    }

    // Return specific config for 'minimal' or 'low'
    logger.info(`⚡ Gemini: Using "${normalizedLevel}" thinking level.`);
    return {
        thinkingConfig: {
            thinkingLevel: normalizedLevel as ThinkingLevel
        }
    };
}
