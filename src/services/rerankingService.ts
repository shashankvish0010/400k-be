/**
 * Semantic Reranking Service
 * 
 * Reranks search results based on semantic relevance to the query
 * Uses LLM-based reranking for better accuracy
 */

import { RerankingOptions } from '../types/retrievalStrategies';
import { SearchResult } from './searchService';
import { extractExactMatches } from '../utils/exactMatchDetection';
import { callWithRetry } from '../utils/llmClient';
import { trackError } from './monitoringService';
import { ChatResponse } from './aiService';
import { isExhaustiveQuery } from '../utils/querySpecUtils';
import { RERANKING_LIMITS } from '../config/retrievalConfig';
import { QuerySpec } from '../types/queryTransformation';
import logger from '../utils/logger';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Rerank results based on semantic relevance
 * Preserves exact matches at the top
 * Supports dynamic filtering by score threshold
 */
export async function rerankResults(
  query: string,
  results: SearchResult[],
  topKOrOptions?: number | { topK?: number; returnAll?: boolean; minScore?: number; maxLimit?: number; querySpec?: QuerySpec }
): Promise<SearchResult[]> {
  if (results.length === 0) {
    return [];
  }

  // Parse options
  const options = typeof topKOrOptions === 'object' ? topKOrOptions : { topK: topKOrOptions };
  const topK = options.topK ?? 20;
  const returnAll = options.returnAll ?? false;
  const minScore = options.minScore;
  const maxLimit = options.maxLimit;

  logger.info('🔄 Starting semantic reranking:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    inputResults: results.length,
    topK,
    returnAll,
    minScore,
    maxLimit
  });

  try {
    // Extract exact matches from query
    const exactMatches = extractExactMatches(query);
    
    // Separate chunks with exact matches from those without
    const chunksWithExactMatches: SearchResult[] = [];
    const chunksWithoutExactMatches: SearchResult[] = [];
    
    if (exactMatches.length > 0) {
      results.forEach(chunk => {
        const chunkText = (chunk.text || '').toUpperCase();
        const hasExactMatch = exactMatches.some(match => 
          chunkText.includes(match.toUpperCase())
        );
        
        if (hasExactMatch) {
          chunksWithExactMatches.push(chunk);
        } else {
          chunksWithoutExactMatches.push(chunk);
        }
      });
      
      logger.info('🎯 Exact match preservation:', {
        exactMatches,
        chunksWithExactMatches: chunksWithExactMatches.length,
        chunksWithoutExactMatches: chunksWithoutExactMatches.length
      });
    } else {
      chunksWithoutExactMatches.push(...results);
    }
    
    // Take top candidates for reranking (to save tokens)
    // Prioritize chunks without exact matches for reranking (exact matches stay at top)
    // For exhaustive queries, rerank more chunks (500 vs 50)
    const querySpec = typeof topKOrOptions === 'object' ? topKOrOptions.querySpec : undefined;
    const requiresExhaustive = isExhaustiveQuery(querySpec);
    const rerankLimit = requiresExhaustive 
      ? RERANKING_LIMITS.EXHAUSTIVE 
      : RERANKING_LIMITS.NORMAL;
    
    const candidatesToRerank = chunksWithoutExactMatches.slice(0, Math.min(rerankLimit, chunksWithoutExactMatches.length));
    
    logger.info('📊 Reranking configuration:', {
      requiresExhaustive,
      rerankLimit,
      candidatesToRerank: candidatesToRerank.length,
      totalChunksWithoutExactMatches: chunksWithoutExactMatches.length
    });
    
    // Batch rerank only non-exact-match chunks
    const reranked = candidatesToRerank.length > 0 
      ? await batchRerank(query, candidatesToRerank, querySpec)
      : [];
    
    // Combine: exact matches first, then reranked, then remaining
    const remaining = chunksWithoutExactMatches.slice(candidatesToRerank.length);
    const combined = [
      ...chunksWithExactMatches, // Exact matches at the top
      ...reranked,                // Reranked non-exact matches
      ...remaining                 // Remaining chunks
    ];
    
    // Apply dynamic filtering if enabled
    let finalResults: SearchResult[];
    if (returnAll && minScore !== undefined) {
      // Filter by minimum score threshold
      finalResults = combined.filter(chunk => (chunk.score || 0) >= minScore);
      
      // Apply max limit if specified
      if (maxLimit !== undefined && finalResults.length > maxLimit) {
        finalResults = finalResults.slice(0, maxLimit);
        logger.info('📊 Max limit applied:', { 
          beforeLimit: combined.filter(c => (c.score || 0) >= minScore).length,
          afterLimit: finalResults.length 
        });
      }
      
      logger.info('🎯 Dynamic filtering applied:', {
        totalReranked: combined.length,
        qualifiedByScore: combined.filter(c => (c.score || 0) >= minScore).length,
        finalCount: finalResults.length,
        minScore,
        avgScore: finalResults.length > 0 
          ? finalResults.reduce((sum, c) => sum + (c.score || 0), 0) / finalResults.length 
          : 0
      });
    } else if (returnAll) {
      // Return all reranked chunks without filtering
      finalResults = combined;
    } else {
      // Traditional topK approach
      finalResults = combined.slice(0, topK);
    }
    
    logger.info('✅ Reranking complete:', {
      exactMatchesPreserved: chunksWithExactMatches.length,
      reranked: reranked.length,
      finalResults: finalResults.length,
      method: returnAll ? (minScore !== undefined ? 'dynamic-filter' : 'all') : 'topK'
    });
    
    return finalResults;
  } catch (error) {
    logger.error('❌ Reranking failed:', error);
    
    // Track error metrics
    const errorMessage = error instanceof Error ? error.message : String(error);
    trackError({
      operation: 'reranking',
      errorType: 'retryable', // Reranking failures are typically retryable
      errorMessage,
      timestamp: new Date(),
      context: {
        query: query.substring(0, 100),
        resultsCount: results.length
      }
    });
    
    // Return original results on error
    const fallbackTopK = typeof topKOrOptions === 'object' ? (topKOrOptions.topK ?? 20) : topKOrOptions;
    return results.slice(0, fallbackTopK);
  }
}

/**
 * Calculate relevance score for a single chunk
 */
async function calculateRelevanceScore(
  query: string,
  chunk: SearchResult
): Promise<number> {
  try {
    const service = await getAIService();
    
    const chunkText = chunk.text || '';
    const truncatedText = chunkText.substring(0, 1000); // Limit text length
    
    const prompt = `Rate how relevant the following document chunk is to the query on a scale of 0.0 to 1.0.

Query: "${query}"

Document chunk:
${truncatedText}${chunkText.length > 1000 ? '...' : ''}

Respond with only a number between 0.0 and 1.0 (e.g., 0.85).`;

    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        maxTokens: 10,
        temperature: 0.1
      }),
      'relevance scoring',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse score
    const scoreMatch = response.text.match(/0?\.\d+|1\.0|\d+/);
    if (scoreMatch) {
      const score = parseFloat(scoreMatch[0]);
      return Math.max(0, Math.min(1, score));
    }
  } catch (error) {
    logger.warn('Failed to calculate relevance score:', error);
  }

  // Fallback: use original score
  return chunk.score || 0;
}

/**
 * Batch rerank multiple chunks
 */
async function batchRerank(
  query: string,
  chunks: SearchResult[],
  querySpec?: QuerySpec
): Promise<SearchResult[]> {
  if (chunks.length === 0) {
    return [];
  }

  // For efficiency, use a single LLM call to rerank all chunks
  try {
    const service = await getAIService();
    
    const chunksText = chunks.map((chunk, index) => {
      const text = (chunk.text || '').substring(0, 500);
      return `[${index + 1}] ${text}${chunk.text && chunk.text.length > 500 ? '...' : ''}`;
    }).join('\n\n');

    const prompt = `Rank the following document chunks by relevance to the query. Return a JSON array of chunk indices (1-based) in order of relevance (most relevant first).

Query: "${query}"

Document chunks:
${chunksText}

Respond with only a JSON array of numbers: [1, 3, 2, ...]`;

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 200,
      temperature: 0.1
    });

    // Parse ranking
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const ranking = JSON.parse(jsonMatch[0]);
      if (Array.isArray(ranking)) {
        // Reorder chunks based on ranking
        const reranked: SearchResult[] = [];
        const used = new Set<number>();
        
        for (const rank of ranking) {
          const index = rank - 1; // Convert to 0-based
          if (index >= 0 && index < chunks.length && !used.has(index)) {
            reranked.push(chunks[index]);
            used.add(index);
          }
        }
        
        // Add any chunks not in ranking
        for (let i = 0; i < chunks.length; i++) {
          if (!used.has(i)) {
            reranked.push(chunks[i]);
          }
        }
        
        return reranked;
      }
    }
  } catch (error) {
    logger.warn('Batch reranking failed, falling back to individual scoring:', error);
  }

  // Fallback: calculate scores individually (slower but more reliable)
  const scoredChunks = await Promise.all(
    chunks.map(async (chunk) => {
      const score = await calculateRelevanceScore(query, chunk);
      return { chunk, score };
    })
  );

  // Sort by score (descending)
  scoredChunks.sort((a, b) => b.score - a.score);
  
  return scoredChunks.map(item => ({
    ...item.chunk,
    score: item.score // Update score with reranked score
  }));
}

