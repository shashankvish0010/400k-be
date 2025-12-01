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
import logger from '../utils/logger';

// Singleton instances for performance optimization
let gptClientInstance: AIProviderAdapter | null = null;
let geminiClientInstance: AIProviderAdapter | null = null;

/**
 * Get the AI client type from environment variable
 * Defaults to 'gpt' if not set for backward compatibility
 */
function getClientType(): AIClientType {
  const aiType = (process.env.AI_TYPE || 'gpt').toLowerCase();
  
  if (aiType === 'gemini') {
    return 'gemini';
  } else if (aiType === 'gpt') {
    return 'gpt';
  } else {
    logger.warn(`⚠️ Invalid AI_TYPE "${aiType}", defaulting to "gpt"`);
    return 'gpt';
  }
}

/**
 * Get AI client instance based on environment configuration or forced type
 * Uses singleton pattern for performance optimization
 * 
 * @param type - Optional client type to force. If provided, uses this type instead of AI_TYPE env var.
 *               If not provided, uses AI_TYPE env var (defaults to 'gpt').
 * @returns AIProviderAdapter instance (GPT or Gemini)
 */
export function getAiClient(type?: AIClientType): AIProviderAdapter {
  // If type is provided, use it; otherwise use environment variable
  const clientType = type || getClientType();
  
  try {
    if (clientType === 'gemini') {
      // Return singleton Gemini client instance
      if (!geminiClientInstance) {
        logger.info('🔧 Initializing Gemini client...');
        geminiClientInstance = createGeminiAdapter();
        logger.info('✅ Gemini client initialized');
      }
      return geminiClientInstance;
    } else {
      // Return singleton GPT client instance (default)
      if (!gptClientInstance) {
        logger.info('🔧 Initializing GPT client...');
        gptClientInstance = createGPTAdapter();
        logger.info('✅ GPT client initialized');
      }
      return gptClientInstance;
    }
  } catch (error: any) {
    logger.error(`❌ Failed to initialize ${clientType} client:`, error);
    // Fallback to GPT if Gemini fails
    if (clientType === 'gemini') {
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
  logger.info('🔄 AI client instances reset');
}

/**
 * Get current client type being used
 */
export function getCurrentClientType(): AIClientType {
  return getClientType();
}

