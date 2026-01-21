/**
 * Gemini Token Counter
 * 
 * Uses Gemini's official countTokens API for accurate token counting
 * Falls back to estimation if API call fails
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import logger from './logger';
import { countTokens as estimateTokens } from './contextWindowManager';

/**
 * Check if a model is a Gemini model
 */
function isGeminiModel(model: string): boolean {
  return model.startsWith('gemini-') || model.includes('gemini');
}

/**
 * Count tokens using Gemini's official API
 * This is the most accurate method for Gemini models
 * 
 * @param text - Text to count tokens for
 * @param model - Gemini model name (e.g., 'gemini-3-flash-preview')
 * @param apiKey - Gemini API key (optional, will try to get from key pool if not provided)
 * @returns Promise<number> - Accurate token count from Gemini API
 */
export async function countGeminiTokens(
  text: string,
  model: string,
  apiKey?: string
): Promise<number> {
  if (!text || !text.trim()) {
    return 0;
  }

  if (!isGeminiModel(model)) {
    // Not a Gemini model, use estimation
    return estimateTokens(text);
  }

  // Try to get API key if not provided
  if (!apiKey) {
    try {
      const { getKeyPool } = await import('../utils/geminiKeyPool');
      const keyPool = getKeyPool();
      apiKey = await keyPool.getKeyWithWait();
    } catch (error) {
      logger.warn('⚠️ Could not get Gemini API key for token counting, using estimation', {
        error: error instanceof Error ? error.message : String(error)
      });
      return estimateTokens(text);
    }
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey);
    const genModel = genAI.getGenerativeModel({ model });

    // Convert text to Gemini format
    const contents = [{
      role: 'user' as const,
      parts: [{ text }]
    }];

    // Call Gemini's official countTokens API
    // Type assertion needed because Gemini SDK has strict types
    const result = await genModel.countTokens({ contents: contents as any });
    
    const tokenCount = result.totalTokens || 0;
    
    logger.debug('✅ Gemini official token count:', {
      model,
      textLength: text.length,
      tokenCount,
      estimatedTokens: estimateTokens(text),
      difference: tokenCount - estimateTokens(text)
    });

    return tokenCount;
  } catch (error) {
    // Fallback to estimation if API call fails
    logger.warn('⚠️ Gemini countTokens API failed, using estimation fallback:', {
      model,
      error: error instanceof Error ? error.message : String(error),
      textLength: text.length
    });
    return estimateTokens(text);
  }
}

/**
 * Count tokens for Gemini messages (array format)
 * Uses Gemini's official API for accurate counting
 * 
 * @param geminiMessages - Array of Gemini-formatted messages (same format as convertMessagesToGeminiFormat)
 * @param model - Gemini model name
 * @param apiKey - Gemini API key (optional)
 * @returns Promise<number> - Accurate token count
 */
export async function countGeminiMessageTokens(
  geminiMessages: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>,
  model: string,
  apiKey?: string
): Promise<number> {
  if (!geminiMessages || geminiMessages.length === 0) {
    return 0;
  }

  if (!isGeminiModel(model)) {
    // Not a Gemini model, use estimation
    return geminiMessages.reduce((sum, msg) => {
      const text = msg.parts?.[0]?.text || '';
      return sum + estimateTokens(text);
    }, 0);
  }

  // Try to get API key if not provided
  if (!apiKey) {
    try {
      const { getKeyPool } = await import('../utils/geminiKeyPool');
      const keyPool = getKeyPool();
      apiKey = await keyPool.getKeyWithWait();
    } catch (error) {
      logger.warn('⚠️ Could not get Gemini API key for token counting, using estimation', {
        error: error instanceof Error ? error.message : String(error)
      });
      return geminiMessages.reduce((sum, msg) => {
        const text = msg.parts?.[0]?.text || '';
        return sum + estimateTokens(text);
      }, 0);
    }
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey);
    const genModel = genAI.getGenerativeModel({ model });

    // Call Gemini's official countTokens API with messages
    // Type assertion needed because Gemini SDK expects Content[] type
    const result = await genModel.countTokens({ 
      contents: geminiMessages as any 
    });
    
    const tokenCount = result.totalTokens || 0;
    
    // Calculate estimated for comparison
    const estimated = geminiMessages.reduce((sum, msg) => {
      const text = msg.parts?.[0]?.text || '';
      return sum + estimateTokens(text);
    }, 0);

    logger.debug('✅ Gemini official message token count:', {
      model,
      messageCount: geminiMessages.length,
      tokenCount,
      estimatedTokens: estimated,
      difference: tokenCount - estimated
    });

    return tokenCount;
  } catch (error) {
    // Fallback to estimation if API call fails
    logger.warn('⚠️ Gemini countTokens API failed, using estimation fallback:', {
      model,
      error: error instanceof Error ? error.message : String(error),
      messageCount: geminiMessages.length
    });
    return geminiMessages.reduce((sum, msg) => {
      const text = msg.parts?.[0]?.text || '';
      return sum + estimateTokens(text);
    }, 0);
  }
}

/**
 * Synchronous token counting with model detection
 * Uses appropriate tokenizer based on model type
 * 
 * @param text - Text to count tokens for
 * @param model - Model name (optional, for model-specific counting)
 * @returns number - Token count (estimated if model-specific API not available)
 */
export function countTokensSmart(text: string, model?: string): number {
  if (!text || !text.trim()) {
    return 0;
  }

  // If Gemini model specified, we can't use sync API, so use estimation
  // For async accurate counting, use countGeminiTokens
  if (model && isGeminiModel(model)) {
    // Use estimation for now (caller should use async countGeminiTokens for accuracy)
    return estimateTokens(text);
  }

  // For OpenAI/Claude models, use tiktoken if available
  return estimateTokens(text);
}
