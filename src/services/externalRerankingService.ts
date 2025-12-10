/**
 * External Reranking Service
 * 
 * Supports external rerankers (Cohere, Voyage) as cheaper alternatives
 * to LLM-based reranking, with fallback to LLM reranking.
 */

import { SearchResult } from './searchService';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { isCircuitOpen, recordSuccess, recordFailure } from '../utils/circuitBreaker';
import { rerankResults } from './rerankingService';
import logger from '../utils/logger';

/**
 * Rerank results using Cohere reranker
 * 
 * @param query - Search query
 * @param chunks - Chunks to rerank
 * @param topK - Number of top results to return
 * @returns Reranked chunks
 */
export async function rerankWithCohere(
  query: string,
  chunks: SearchResult[],
  topK: number
): Promise<SearchResult[]> {
  const featureName = 'cohere_reranker';
  
  // Check feature flag
  if (!FEATURE_FLAGS.ENABLE_COHERE_RERANKER) {
    logger.debug('Cohere reranker disabled, falling back to LLM reranking');
    return await fallbackToLLMReranking(query, chunks, topK);
  }
  
  // Check circuit breaker
  if (isCircuitOpen(featureName)) {
    logger.warn('Circuit breaker open for Cohere reranker, falling back to LLM reranking');
    return await fallbackToLLMReranking(query, chunks, topK);
  }
  
  try {
    const cohereApiKey = process.env.COHERE_API_KEY;
    if (!cohereApiKey) {
      logger.warn('Cohere API key not found, falling back to LLM reranking');
      return await fallbackToLLMReranking(query, chunks, topK);
    }
    
    // Import Cohere SDK (if available)
    let cohere: any;
    try {
      cohere = require('cohere-ai');
    } catch (error) {
      logger.warn('Cohere SDK not installed, falling back to LLM reranking');
      return await fallbackToLLMReranking(query, chunks, topK);
    }
    
    const cohereClient = cohere.CohereClient({ token: cohereApiKey });
    
    // Prepare documents for reranking
    const documents = chunks.map(chunk => chunk.text || '');
    
    // Call Cohere rerank API
    const response = await cohereClient.rerank({
      model: 'rerank-english-v3.0', // or 'rerank-multilingual-v3.0'
      query,
      documents,
      topN: topK
    });
    
    // Map results back to SearchResult format
    const rerankedChunks: SearchResult[] = [];
    for (const result of response.results) {
      const originalChunk = chunks[result.index];
      rerankedChunks.push({
        ...originalChunk,
        score: result.relevanceScore || originalChunk.score || 0
      });
    }
    
    // Add any chunks not in reranked results (with lower scores)
    const rerankedIndices = new Set(response.results.map((r: any) => r.index));
    for (let i = 0; i < chunks.length; i++) {
      if (!rerankedIndices.has(i)) {
        rerankedChunks.push({
          ...chunks[i],
          score: (chunks[i].score || 0) * 0.5 // Reduce score for non-reranked chunks
        });
      }
    }
    
    recordSuccess(featureName);
    
    logger.info('✅ Cohere reranking complete:', {
      query: query.substring(0, 50),
      inputChunks: chunks.length,
      rerankedChunks: rerankedChunks.length
    });
    
    return rerankedChunks.slice(0, topK);
  } catch (error) {
    recordFailure(featureName);
    logger.error('❌ Cohere reranking failed, falling back to LLM reranking:', error);
    return await fallbackToLLMReranking(query, chunks, topK);
  }
}

/**
 * Rerank results using Voyage reranker
 * 
 * @param query - Search query
 * @param chunks - Chunks to rerank
 * @param topK - Number of top results to return
 * @returns Reranked chunks
 */
export async function rerankWithVoyage(
  query: string,
  chunks: SearchResult[],
  topK: number
): Promise<SearchResult[]> {
  const featureName = 'voyage_reranker';
  
  // Check feature flag
  if (!FEATURE_FLAGS.ENABLE_VOYAGE_RERANKER) {
    logger.debug('Voyage reranker disabled, falling back to LLM reranking');
    return await fallbackToLLMReranking(query, chunks, topK);
  }
  
  // Check circuit breaker
  if (isCircuitOpen(featureName)) {
    logger.warn('Circuit breaker open for Voyage reranker, falling back to LLM reranking');
    return await fallbackToLLMReranking(query, chunks, topK);
  }
  
  try {
    const voyageApiKey = process.env.VOYAGE_API_KEY;
    if (!voyageApiKey) {
      logger.warn('Voyage API key not found, falling back to LLM reranking');
      return await fallbackToLLMReranking(query, chunks, topK);
    }
    
    // Import Voyage SDK (if available)
    let voyage: any;
    try {
      voyage = require('@voyageai/voyage');
    } catch (error) {
      logger.warn('Voyage SDK not installed, falling back to LLM reranking');
      return await fallbackToLLMReranking(query, chunks, topK);
    }
    
    const voyageClient = new voyage.Voyage(voyageApiKey);
    
    // Prepare documents for reranking
    const documents = chunks.map(chunk => chunk.text || '');
    
    // Call Voyage rerank API
    const response = await voyageClient.rerank({
      model: 'rerank-lite-1', // or 'rerank-1'
      query,
      documents,
      topK
    });
    
    // Map results back to SearchResult format
    const rerankedChunks: SearchResult[] = [];
    for (const result of response.data) {
      const originalChunk = chunks[result.index];
      rerankedChunks.push({
        ...originalChunk,
        score: result.relevanceScore || originalChunk.score || 0
      });
    }
    
    // Add any chunks not in reranked results (with lower scores)
    const rerankedIndices = new Set(response.data.map((r: any) => r.index));
    for (let i = 0; i < chunks.length; i++) {
      if (!rerankedIndices.has(i)) {
        rerankedChunks.push({
          ...chunks[i],
          score: (chunks[i].score || 0) * 0.5 // Reduce score for non-reranked chunks
        });
      }
    }
    
    recordSuccess(featureName);
    
    logger.info('✅ Voyage reranking complete:', {
      query: query.substring(0, 50),
      inputChunks: chunks.length,
      rerankedChunks: rerankedChunks.length
    });
    
    return rerankedChunks.slice(0, topK);
  } catch (error) {
    recordFailure(featureName);
    logger.error('❌ Voyage reranking failed, falling back to LLM reranking:', error);
    return await fallbackToLLMReranking(query, chunks, topK);
  }
}

/**
 * Fallback to LLM-based reranking
 */
async function fallbackToLLMReranking(
  query: string,
  chunks: SearchResult[],
  topK: number
): Promise<SearchResult[]> {
  logger.info('🔄 Falling back to LLM reranking');
  
  try {
    return await rerankResults(query, chunks, topK);
  } catch (error) {
    logger.error('❌ LLM reranking fallback also failed:', error);
    // Final fallback: return original chunks sorted by score
    return [...chunks]
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, topK);
  }
}

/**
 * Rerank using external reranker (auto-selects based on feature flags)
 */
export async function rerankWithExternal(
  query: string,
  chunks: SearchResult[],
  topK: number
): Promise<SearchResult[]> {
  // Try Cohere first if enabled
  if (FEATURE_FLAGS.ENABLE_COHERE_RERANKER) {
    try {
      return await rerankWithCohere(query, chunks, topK);
    } catch (error) {
      logger.warn('Cohere reranking failed, trying Voyage:', error);
    }
  }
  
  // Try Voyage if enabled
  if (FEATURE_FLAGS.ENABLE_VOYAGE_RERANKER) {
    try {
      return await rerankWithVoyage(query, chunks, topK);
    } catch (error) {
      logger.warn('Voyage reranking failed, falling back to LLM:', error);
    }
  }
  
  // Fallback to LLM reranking
  return await fallbackToLLMReranking(query, chunks, topK);
}
