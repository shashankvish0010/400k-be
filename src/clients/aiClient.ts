/**
 * Centralized AI Client Factory
 * 
 * Provides a single entry point for getting AI client instances.
 * Reads client type from process.env.AI_TYPE and returns appropriate adapter.
 */

import { AIClientType } from '../types/aiClient';
import { AIProviderAdapter } from '../services/aiService';
import { createGPTAdapter } from './adapters/gptAdapter';
import { createGeminiAdapter } from './adapters/geminiAdapter';
import { createClaudeAdapter } from './adapters/claudeAdapter';
import { createMinimaxAdapter } from './adapters/minimaxAdapter';
import logger from '../utils/logger';
import { resetKeyPool } from '../utils/geminiKeyPool';

// Singleton instances for performance optimization
let gptClientInstance: AIProviderAdapter | null = null;
let geminiClientInstance: AIProviderAdapter | null = null;
let claudeClientInstance: AIProviderAdapter | null = null;
let minimaxClientInstance: AIProviderAdapter | null = null;

/**
 * Get the AI client type from environment variable
 * Defaults to 'claude' if not set (Claude 4.5 Sonnet is the default)
 */
function getClientType(): AIClientType {
  const aiType = (process.env.AI_TYPE || 'claude').toLowerCase();

  if (aiType === 'claude') {
    return 'claude';
  } else if (aiType === 'gemini') {
    return 'gemini';
  } else if (aiType === 'gpt') {
    return 'gpt';
  } else if (aiType === 'minimax') {
    return 'minimax';
  } else {
    logger.warn(`⚠️ Invalid AI_TYPE "${aiType}", defaulting to "claude"`);
    return 'claude';
  }
}

/**
 * Get AI client instance based on environment configuration or forced type
 * Uses singleton pattern for performance optimization
 * 
 * @param type - Optional client type to force. If provided, uses this type instead of AI_TYPE env var.
 *               If not provided, uses AI_TYPE env var (defaults to 'claude').
 * @returns AIProviderAdapter instance (GPT, Gemini, or Claude)
 */
export function getAiClient(type?: AIClientType): AIProviderAdapter {
  // If type is provided, use it; otherwise use environment variable
  const clientType = type || getClientType();

  try {
    if (clientType === 'claude') {
      // Return singleton Claude client instance
      if (!claudeClientInstance) {
        logger.info('🔧 Initializing Claude client...');
        claudeClientInstance = createClaudeAdapter();
        logger.info('✅ Claude client initialized');
      }
      return claudeClientInstance;
    } else if (clientType === 'minimax') {
      if (!minimaxClientInstance) {
        logger.info('🔧 Initializing MiniMax client...');
        minimaxClientInstance = createMinimaxAdapter();
        logger.info('✅ MiniMax client initialized');
      }
      return minimaxClientInstance;
    } else if (clientType === 'gemini') {
      // Return singleton Gemini client instance
      if (!geminiClientInstance) {
        logger.info('🔧 Initializing Gemini client...');
        geminiClientInstance = createGeminiAdapter();
        logger.info('✅ Gemini client initialized');
      }
      return geminiClientInstance;
    } else {
      // Return singleton GPT client instance
      if (!gptClientInstance) {
        logger.info('🔧 Initializing GPT client...');
        gptClientInstance = createGPTAdapter();
        logger.info('✅ GPT client initialized');
      }
      return gptClientInstance;
    }
  } catch (error: any) {
    logger.error(`❌ Failed to initialize ${clientType} client:`, error);
    // Fallback chain: Claude → GPT → error
    if (clientType === 'claude') {
      logger.warn('⚠️ Falling back to GPT client due to Claude initialization failure');
      if (!gptClientInstance) {
        gptClientInstance = createGPTAdapter();
      }
      return gptClientInstance;
    } else if (clientType === 'gemini') {
      logger.warn('⚠️ Falling back to GPT client due to Gemini initialization failure');
      if (!gptClientInstance) {
        gptClientInstance = createGPTAdapter();
      }
      return gptClientInstance;
    }
    throw error;
  }
}

/**
 * Reset client instances (useful for testing)
 */
export function resetClients(): void {
  gptClientInstance = null;
  geminiClientInstance = null;
  claudeClientInstance = null;
  minimaxClientInstance = null;
  resetKeyPool(); // Also reset Gemini key pool
  logger.info('🔄 AI client instances reset');
}

/**
 * Get current client type being used
 */
export function getCurrentClientType(): AIClientType {
  return getClientType();
}

