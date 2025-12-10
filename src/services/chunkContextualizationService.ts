/**
 * Chunk Contextualization Service
 * 
 * Contextualizes chunks during indexing using Anthropic's approach
 * to improve retrieval accuracy (49% reduction in retrieval failures).
 * 
 * This is a one-time cost during indexing that improves all future retrievals.
 */

import { FEATURE_FLAGS } from '../config/featureFlags';
import { isCircuitOpen, recordSuccess, recordFailure } from '../utils/circuitBreaker';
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
 * Chunk with metadata
 */
export interface Chunk {
  text: string;
  chunk_id?: string;
  doc_id?: string;
  page_number?: number;
  section_title?: string;
  metadata?: Record<string, any>;
}

/**
 * Document metadata
 */
export interface DocumentMetadata {
  doc_id: string;
  doc_name: string;
  doc_type?: string;
  parties?: string[];
  topics?: string[];
  date?: string;
}

/**
 * Contextualized chunk
 */
export interface ContextualizedChunk {
  originalText: string;
  contextualizedText: string;
  confidence: number;
  metadata?: Record<string, any>;
}

/**
 * Contextualize a chunk using full document context
 * 
 * Based on Anthropic's contextual retrieval approach:
 * - Uses full document to provide context for each chunk
 * - Improves retrieval accuracy by 49%
 * - One-time cost during indexing
 * 
 * @param chunk - Chunk to contextualize
 * @param fullDocument - Full document text
 * @param documentMetadata - Document metadata
 * @returns Contextualized chunk
 */
export async function contextualizeChunk(
  chunk: Chunk,
  fullDocument: string,
  documentMetadata: DocumentMetadata
): Promise<ContextualizedChunk> {
  const featureName = 'chunk_contextualization';
  
  // Check feature flag
  if (!FEATURE_FLAGS.ENABLE_CHUNK_CONTEXTUALIZATION) {
    logger.debug('Chunk contextualization disabled, returning original chunk');
    return {
      originalText: chunk.text,
      contextualizedText: chunk.text,
      confidence: 1.0
    };
  }
  
  // Check circuit breaker
  if (isCircuitOpen(featureName)) {
    logger.warn('Circuit breaker open for chunk contextualization, returning original chunk');
    return {
      originalText: chunk.text,
      contextualizedText: chunk.text,
      confidence: 1.0
    };
  }
  
  try {
    const service = await getAIService();
    
    // Build contextualization prompt (based on Anthropic's approach)
    const prompt = buildContextualizationPrompt(chunk, fullDocument, documentMetadata);
    
    // Use prompt caching if available (Anthropic models support this)
    const usePromptCaching = process.env.ENABLE_PROMPT_CACHING === 'true';
    
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      model: 'claude-3-5-sonnet', // Use Claude for best contextualization
      temperature: 0.1, // Low temperature for consistent contextualization
      maxTokens: Math.min(2000, chunk.text.length * 2), // Allow expansion but limit
      ...(usePromptCaching ? { cache_control: { type: 'ephemeral' } } : {})
    });
    
    const contextualizedText = response.text.trim();
    
    // Validate contextualization quality
    const confidence = validateContextualization(chunk.text, contextualizedText);
    
    recordSuccess(featureName);
    
    logger.debug('✅ Chunk contextualized:', {
      chunkId: chunk.chunk_id,
      originalLength: chunk.text.length,
      contextualizedLength: contextualizedText.length,
      confidence
    });
    
    return {
      originalText: chunk.text,
      contextualizedText,
      confidence,
      metadata: {
        docId: documentMetadata.doc_id,
        docName: documentMetadata.doc_name,
        pageNumber: chunk.page_number
      }
    };
  } catch (error) {
    recordFailure(featureName);
    logger.warn('⚠️ Chunk contextualization failed, using original:', error);
    
    // Fallback to original chunk
    return {
      originalText: chunk.text,
      contextualizedText: chunk.text,
      confidence: 1.0
    };
  }
}

/**
 * Build contextualization prompt
 * 
 * Based on Anthropic's research on contextual retrieval
 */
function buildContextualizationPrompt(
  chunk: Chunk,
  fullDocument: string,
  documentMetadata: DocumentMetadata
): string {
  const docContext = documentMetadata.doc_name || documentMetadata.doc_id;
  const parties = documentMetadata.parties?.length ? `Parties: ${documentMetadata.parties.join(', ')}` : '';
  const topics = documentMetadata.topics?.length ? `Topics: ${documentMetadata.topics.join(', ')}` : '';
  const date = documentMetadata.date ? `Date: ${documentMetadata.date}` : '';
  
  return `You are contextualizing a document chunk for improved retrieval. Your task is to enhance the chunk text with relevant context from the full document while preserving the original information.

## Document Context:
Document: ${docContext}
${parties ? parties + '\n' : ''}${topics ? topics + '\n' : ''}${date ? date + '\n' : ''}

## Full Document (for context):
${fullDocument.substring(0, 10000)}${fullDocument.length > 10000 ? '...' : ''}

## Chunk to Contextualize:
${chunk.text}

## Your Task:
Enhance the chunk text by:
1. Adding relevant context from the document (e.g., "In the contract between X and Y...")
2. Clarifying ambiguous references (e.g., "the defendant" → "the defendant, John Doe")
3. Preserving all original information
4. Making the chunk more self-contained for retrieval

## Guidelines:
- Keep the enhanced text concise (max 2x original length)
- Preserve exact quotes, numbers, and technical terms
- Add context only when it improves retrieval accuracy
- Maintain the original meaning and information

Return ONLY the enhanced chunk text, no explanations.`;
}

/**
 * Validate contextualization quality
 */
function validateContextualization(
  originalText: string,
  contextualizedText: string
): number {
  // Basic validation: check if contextualized text contains original text
  const originalLower = originalText.toLowerCase();
  const contextualizedLower = contextualizedText.toLowerCase();
  
  // Check if original content is preserved
  const wordsPreserved = originalLower.split(/\s+/).filter(word => 
    contextualizedLower.includes(word)
  ).length;
  
  const preservationRatio = wordsPreserved / originalLower.split(/\s+/).length;
  
  // Check if contextualized text is not too long (max 3x original)
  const lengthRatio = contextualizedText.length / originalText.length;
  const lengthPenalty = lengthRatio > 3 ? 0.5 : 1.0;
  
  // Confidence score
  const confidence = Math.min(1.0, preservationRatio * lengthPenalty);
  
  return confidence;
}

/**
 * Batch contextualize chunks (for efficient processing during indexing)
 */
export async function contextualizeChunksBatch(
  chunks: Chunk[],
  fullDocument: string,
  documentMetadata: DocumentMetadata
): Promise<ContextualizedChunk[]> {
  logger.info('🔄 Batch contextualizing chunks:', {
    chunkCount: chunks.length,
    docId: documentMetadata.doc_id
  });
  
  // Process in smaller batches to avoid overwhelming the LLM
  const batchSize = parseInt(process.env.CONTEXTUALIZATION_BATCH_SIZE || '10', 10);
  const results: ContextualizedChunk[] = [];
  
  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize);
    
    const batchResults = await Promise.allSettled(
      batch.map(chunk => contextualizeChunk(chunk, fullDocument, documentMetadata))
    );
    
    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        logger.warn('⚠️ Chunk contextualization failed in batch:', result.reason);
        // Add original chunk as fallback
        results.push({
          originalText: batch[0].text,
          contextualizedText: batch[0].text,
          confidence: 1.0
        });
      }
    }
  }
  
  logger.info('✅ Batch contextualization complete:', {
    processed: results.length,
    averageConfidence: results.reduce((sum, r) => sum + r.confidence, 0) / results.length
  });
  
  return results;
}
