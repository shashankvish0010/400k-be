/**
 * Context Window Detection Utility
 * 
 * Detects when RAG context exceeds LLM context window limits
 * and determines optimal batch sizes for processing.
 */

import { SearchResult } from '../services/searchService';
import { QuerySpec } from '../types/queryTransformation';
import { selectChunksForLLM } from './contextWindowManager';
import logger from './logger';

/**
 * Model context window limits (in tokens)
 * Updated December 2024: GPT-5.1 now supports 400k context
 */
const MODEL_CONTEXT_LIMITS: Record<string, number> = {
  'gpt-5.1': 400000,  // Updated: 400k context window
  'gpt-5-latest': 400000,  // Updated: 400k context window
  'gpt-4': 8192,
  'gpt-4-turbo': 128000,
  'gpt-4o': 128000,
  'gpt-3.5-turbo': 16385,
  'claude-3-opus': 200000,
  'claude-3-sonnet': 200000,
  'claude-3-haiku': 200000,
  'claude-3-5-sonnet': 200000,
  'claude-sonnet-4-5': 200000,  // Claude 4.5 Sonnet
  'gemini-pro': 32768,
  'gemini-2.5-pro': 1048576,  // 1,048,576 tokens (1M) - Official per Google Cloud docs
  'gemini-3-flash-preview': 1048576,  // 1,048,576 tokens (1M) - Official per Google Cloud docs
  'gemini-2.0-flash-exp': 1048576,  // 1M tokens
  'gemini-3-pro-preview': 2097152,  // 2M tokens
  'gemini-1.5-pro': 2097152,  // 2M tokens
  'gemini-1.5-flash': 1048576,  // 1M tokens
};

/**
 * Default context window limit (conservative estimate)
 */
const DEFAULT_CONTEXT_LIMIT = 8192;

/**
 * Safety margin for context window (use 80% of limit)
 */
const SAFETY_MARGIN = 0.8;

/**
 * Overflow detection result
 */
export interface OverflowDetection {
  willOverflow: boolean;
  estimatedTokens: number;
  contextLimit: number;
  excessTokens: number;
  recommendedBatchSize: number;
  shouldUseBatchProcessing: boolean;
}

/**
 * Conversation history type
 */
export interface ConversationHistory {
  type: 'user' | 'assistant';
  content: string;
}

/**
 * Detect if context window will overflow
 * 
 * @param chunks - Chunks to analyze
 * @param model - LLM model name
 * @param query - User query
 * @param history - Optional conversation history
 * @returns Overflow detection result
 */
export function detectContextWindowOverflow(
  chunks: SearchResult[],
  model: string,
  query: string,
  history?: ConversationHistory[]
): OverflowDetection {
  // Get context limit for model
  const contextLimit = MODEL_CONTEXT_LIMITS[model] || DEFAULT_CONTEXT_LIMIT;
  const safeLimit = Math.floor(contextLimit * SAFETY_MARGIN);
  
  // Estimate tokens for query and history
  const queryTokens = estimateTokens(query);
  const historyTokens = history 
    ? history.reduce((sum, msg) => sum + estimateTokens(msg.content), 0)
    : 0;
  
  // Estimate tokens for system prompt (conservative estimate)
  const systemPromptTokens = 500;
  
  // Estimate tokens for chunks
  const chunkTokens = chunks.reduce((sum, chunk) => {
    const text = chunk.text || '';
    return sum + estimateTokens(text);
  }, 0);
  
  // Total estimated tokens
  const estimatedTokens = queryTokens + historyTokens + systemPromptTokens + chunkTokens;
  
  const willOverflow = estimatedTokens > safeLimit;
  const excessTokens = willOverflow ? estimatedTokens - safeLimit : 0;
  
  // Calculate recommended batch size
  const tokensPerChunk = chunks.length > 0 ? chunkTokens / chunks.length : 0;
  const availableTokens = safeLimit - queryTokens - historyTokens - systemPromptTokens;
  const recommendedBatchSize = tokensPerChunk > 0
    ? Math.max(1, Math.floor(availableTokens / tokensPerChunk))
    : chunks.length;
  
  return {
    willOverflow,
    estimatedTokens,
    contextLimit,
    excessTokens,
    recommendedBatchSize,
    shouldUseBatchProcessing: willOverflow && chunks.length > 1
  };
}

/**
 * Calculate optimal batch size for processing chunks
 * 
 * @param chunks - Chunks to process
 * @param model - LLM model name
 * @param query - User query
 * @returns Optimal batch size
 */
export function calculateOptimalBatchSize(
  chunks: SearchResult[],
  model: string,
  query: string
): number {
  const detection = detectContextWindowOverflow(chunks, model, query);
  return detection.recommendedBatchSize;
}

/**
 * Determine if batch processing should be used
 * 
 * @param chunks - Chunks to process
 * @param querySpec - Query specification
 * @param model - LLM model name
 * @returns True if batch processing should be used
 */
export function shouldUseBatchProcessing(
  chunks: SearchResult[],
  querySpec: QuerySpec | undefined,
  model: string
): boolean {
  // Always use batch processing for exhaustive queries with many chunks
  if (querySpec?.retrievalCharacteristics?.requiresExhaustiveRetrieval) {
    if (chunks.length > 100) {
      return true;
    }
  }
  
  // Check for context window overflow
  const detection = detectContextWindowOverflow(chunks, model, '');
  return detection.shouldUseBatchProcessing;
}

/**
 * Estimate token count for text (rough approximation)
 * Uses 4 characters per token as a conservative estimate
 * 
 * @param text - Text to estimate
 * @returns Estimated token count
 */
function estimateTokens(text: string): number {
  if (!text) return 0;
  // Rough estimate: 4 characters per token
  // This is conservative and works well for English and most languages
  return Math.ceil(text.length / 4);
}

/**
 * Get context limit for a model
 * 
 * @param model - Model name
 * @returns Context limit in tokens
 */
export function getModelContextLimit(model: string): number {
  return MODEL_CONTEXT_LIMITS[model] || DEFAULT_CONTEXT_LIMIT;
}
