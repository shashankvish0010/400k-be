/**
 * Model Utility Functions
 * 
 * Provides helper functions for getting appropriate model names
 * based on the current AI_TYPE configuration
 */

import { getCurrentClientType } from '../clients/aiClient';

/**
 * Get the default model for the current AI_TYPE
 * Returns Claude model if AI_TYPE=claude, Gemini model if AI_TYPE=gemini, otherwise GPT model
 * 
 * @returns Default model name for the current AI client type
 */
export function getDefaultModel(): string {
  const clientType = getCurrentClientType();
  
  if (clientType === 'claude') {
    return process.env.CLAUDE_MODEL || 'claude-sonnet-4-5';
  } else if (clientType === 'gemini') {
    // Default to Gemini 2.5 Flash for best speed/context balance (1M context, 65k output)
    // Fast, cheaper, good for 80-90% of RAG queries
    // Use gemini-2.5-pro for complex multi-step reasoning or high-stakes queries
    // Can override with GEMINI_MODEL env var
    return process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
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

/**
 * Get model for specific operation type (hybrid routing)
 * Layer 1-2: Always OpenAI (structured tasks)
 * Layer 3: Always Gemini (master-slave aggregation)
 * Default: Respect AI_TYPE
 * 
 * @param operation - Operation type (e.g., 'classification', 'master-slave-aggregation')
 * @returns Model name for the operation
 */
export function getModelForOperation(operation?: string): string {
  if (!operation) {
    return getDefaultModel();
  }
  
  const op = operation.toLowerCase();
  
  // Layer 1-2: Always OpenAI
  const openAIOperations = [
    'classification',
    'extraction',
    'entity-extraction',
    'identifier-extraction',
    'party-extraction',
    'translation',
    'language-detection',
    'query-analysis',
    'task-planning',
    'routing'
  ];
  
  if (openAIOperations.includes(op)) {
    return process.env.OPENAI_MODEL || process.env.CLASSIFICATION_MODEL || process.env.OPENAI_TRANSLATION_MODEL || 'gpt-4o-mini';
  }
  
  // Master-slave: Always Gemini
  if (op === 'master-slave-aggregation' || op === 'slave-processing') {
    return process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
  }
  
  // Default: respect AI_TYPE
  return getDefaultModel();
}


