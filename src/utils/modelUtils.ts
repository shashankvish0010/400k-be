/**
 * Model Utility Functions
 * 
 * Provides helper functions for getting appropriate model names
 * based on the current AI_TYPE configuration
 */

import { getCurrentClientType } from '../clients/aiClient';

/**
 * Get the default model for the current AI_TYPE
 * Returns Gemini model if AI_TYPE=gemini, otherwise GPT model
 * 
 * @returns Default model name for the current AI client type
 */
export function getDefaultModel(): string {
  const clientType = getCurrentClientType();
  
  if (clientType === 'gemini') {
    return process.env.GEMINI_MODEL || 'gemini-3-pro-preview';
  } else {
    return process.env.OPENAI_MODEL || 'gpt-5.1';
  }
}

/**
 * Get the default model for embeddings
 * Always returns GPT embedding model (embeddings always use GPT)
 * 
 * @returns GPT embedding model name
 */
export function getEmbeddingModel(): string {
  return process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
}


