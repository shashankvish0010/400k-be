/**
 * Batch Processing Utilities
 * 
 * Utilities for batching embeddings and LLM calls
 */

import { EmbeddingResult, EmbeddingOptions } from '../services/aiService';
import logger from './logger';

/**
 * Chunk array into smaller arrays
 */
export function chunkArray<T>(array: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

/**
 * Batch embed texts
 */
export async function batchEmbed(
  texts: string[],
  batchSize: number = 100,
  options?: EmbeddingOptions
): Promise<EmbeddingResult[]> {
  if (texts.length === 0) {
    return [];
  }

  logger.info('🔄 Batching embeddings:', {
    total: texts.length,
    batchSize,
    batches: Math.ceil(texts.length / batchSize)
  });

  const chunks = chunkArray(texts, batchSize);
  const results: EmbeddingResult[] = [];

  // Lazy import to avoid circular dependencies
  const aiService = (await import('../services/aiService')).default;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    logger.debug(`Processing batch ${i + 1}/${chunks.length} (${chunk.length} items)`);
    
    try {
      const embeddings = await aiService.embed(chunk, options);
      const embeddingArray = Array.isArray(embeddings) ? embeddings : [embeddings];
      results.push(...embeddingArray);
    } catch (error) {
      logger.error(`❌ Failed to embed batch ${i + 1}:`, error);
      // Continue with other batches
      // Add empty results for failed batch
      for (let j = 0; j < chunk.length; j++) {
        results.push({
          vector: [],
          model: options?.model || 'unknown',
          dimensions: 0
        });
      }
    }
  }

  logger.info('✅ Batch embedding complete:', {
    total: texts.length,
    successful: results.filter(r => r.vector.length > 0).length
  });

  return results;
}

/**
 * Batch LLM calls with concurrency control
 */
export async function batchLLMCalls<T>(
  operations: Array<() => Promise<T>>,
  concurrency: number = 3
): Promise<T[]> {
  if (operations.length === 0) {
    return [];
  }

  logger.info('🔄 Batching LLM calls:', {
    total: operations.length,
    concurrency
  });

  const results: T[] = [];
  const executing: Promise<void>[] = [];

  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i];
    
    // Create promise for this operation
    const promise = (async () => {
      try {
        const result = await operation();
        results[i] = result;
      } catch (error) {
        logger.error(`❌ LLM call ${i + 1} failed:`, error);
        // Store error as result (caller should handle)
        results[i] = error as any;
      }
    })();

    executing.push(promise);

    // If we've reached concurrency limit, wait for one to complete
    if (executing.length >= concurrency) {
      await Promise.race(executing);
      // Remove completed promises
      executing.splice(
        executing.findIndex(p => p === promise),
        1
      );
    }
  }

  // Wait for all remaining operations
  await Promise.all(executing);

  logger.info('✅ Batch LLM calls complete:', {
    total: operations.length,
    successful: results.filter(r => r !== undefined && !(r instanceof Error)).length
  });

  return results;
}

/**
 * Rate limit operations
 */
export async function rateLimit<T>(
  operations: Array<() => Promise<T>>,
  rate: number // Operations per second
): Promise<T[]> {
  if (operations.length === 0) {
    return [];
  }

  const delay = 1000 / rate; // Delay between operations in milliseconds
  const results: T[] = [];

  logger.info('🔄 Rate limiting operations:', {
    total: operations.length,
    rate,
    delay
  });

  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i];
    
    try {
      const result = await operation();
      results.push(result);
    } catch (error) {
      logger.error(`❌ Operation ${i + 1} failed:`, error);
      results.push(error as any);
    }

    // Wait before next operation (except for last one)
    if (i < operations.length - 1) {
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  logger.info('✅ Rate limited operations complete:', {
    total: operations.length,
    successful: results.filter(r => !(r instanceof Error)).length
  });

  return results;
}

