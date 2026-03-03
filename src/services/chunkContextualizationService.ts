import { FEATURE_FLAGS } from '../config/featureFlags';
import { isCircuitOpen, recordSuccess, recordFailure } from '../utils/circuitBreaker';
import logger from '../utils/logger';
import { createMinimaxAdapter } from '../clients/adapters/minimaxAdapter';
import { createGPTAdapter } from '../clients/adapters/gptAdapter';
import { ChatMessage } from './aiService';

// ---------------------------------------------------------------------------
// Provider routing
//   • MiniMax  → heavy-token tasks (full-document contextualization)
//   • OpenAI   → lightweight / fallback calls
// Override model names via env vars:
//   MINIMAX_CONTEXTUALIZATION_MODEL  (default: abab6.5s-chat)
//   OPENAI_CONTEXTUALIZATION_MODEL   (default: gpt-4o-mini)
// ---------------------------------------------------------------------------

let _minimaxAdapter: ReturnType<typeof createMinimaxAdapter> | null = null;
let _gptAdapter: ReturnType<typeof createGPTAdapter> | null = null;

function getMinimaxAdapter() {
  if (!_minimaxAdapter) _minimaxAdapter = createMinimaxAdapter();
  return _minimaxAdapter;
}

function getGPTAdapter() {
  if (!_gptAdapter) _gptAdapter = createGPTAdapter();
  return _gptAdapter;
}

const MINIMAX_MODEL =
  process.env.MINIMAX_CONTEXTUALIZATION_MODEL ||
  process.env.MINIMAX_MODEL ||
  'abab6.5s-chat';

const OPENAI_MODEL =
  process.env.OPENAI_CONTEXTUALIZATION_MODEL ||
  'gpt-4o-mini';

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
    // Build contextualization prompt (full document is in the prompt → heavy token usage)
    const prompt = buildContextualizationPrompt(chunk, fullDocument, documentMetadata);
    const maxTokens = Math.min(2000, chunk.text.length * 2);
    const messages: ChatMessage[] = [{ role: 'user', content: prompt }];

    let contextualizedText: string;

    try {
      // ── Heavy call → MiniMax ──────────────────────────────────────────────
      // The full document is embedded in the prompt, making this token-intensive.
      // MiniMax handles large context more cost-effectively than OpenAI here.
      logger.debug('🟣 Using MiniMax for chunk contextualization (heavy token usage)', {
        chunkId: chunk.chunk_id,
        model: MINIMAX_MODEL,
        estimatedInputTokens: Math.ceil(prompt.length / 4)
      });

      const minimaxResponse = await getMinimaxAdapter().chat(messages, {
        model: MINIMAX_MODEL,
        temperature: 0.1,
        maxTokens
      });

      contextualizedText = minimaxResponse.text.trim();

      logger.debug('✅ MiniMax contextualization response received', {
        chunkId: chunk.chunk_id,
        inputLength: prompt.length,
        outputLength: contextualizedText.length,
        usage: minimaxResponse.usage
      });
    } catch (minimaxError) {
      // ── Lightweight fallback → OpenAI gpt-4o-mini ────────────────────────
      logger.warn('⚠️ MiniMax contextualization failed, falling back to OpenAI:', {
        chunkId: chunk.chunk_id,
        model: OPENAI_MODEL,
        error: minimaxError instanceof Error ? minimaxError.message : String(minimaxError)
      });

      const openaiResponse = await getGPTAdapter().chat(messages, {
        model: OPENAI_MODEL,
        temperature: 0.1,
        maxTokens
      });

      contextualizedText = openaiResponse.text.trim();

      logger.debug('✅ OpenAI fallback contextualization response received', {
        chunkId: chunk.chunk_id,
        model: OPENAI_MODEL,
        outputLength: contextualizedText.length,
        usage: openaiResponse.usage
      });
    }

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
    logger.warn('⚠️ Chunk contextualization failed entirely, using original chunk:', error);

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
