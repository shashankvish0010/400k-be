/**
 * Context Window Manager
 * 
 * Manages LLM context window limits by:
 * - Counting tokens in text
 * - Selecting appropriate chunks for LLM
 * - Handling large document sets with summarization
 */

import { SearchResult } from '../services/searchService';
import { RAG_SYSTEM_PROMPT } from '../prompts/ragPrompts';
import { AnswerTypeCategory } from '../types/retrievalStrategies';
import logger from './logger';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('../services/aiService')).default;
  }
  return aiService;
}

/**
 * Maximum context tokens for different models
 */
const MAX_CONTEXT_TOKENS: Record<string, number> = {
  'gpt-5.1': 128000,
  'gpt-5-latest': 128000,
  'gpt-4o': 128000,
  'gpt-4o-mini': 128000,
  'gpt-4-turbo': 128000,
  'gpt-4': 8192,
  'gpt-3.5-turbo': 16385,
  'claude-3-opus': 200000,
  'claude-3-sonnet': 200000,
  'claude-3-haiku': 200000,
  'claude-3-5-sonnet': 200000,
  // Gemini models
  'gemini-3-pro-preview': 2000000,  // 2M tokens (Gemini 3 Pro)
  'gemini-2.0-flash-exp': 1000000,  // 1M tokens
  'gemini-1.5-pro': 2000000,         // 2M tokens
  'gemini-1.5-flash': 1000000,       // 1M tokens
};

/**
 * Reserved tokens for system prompts, user queries, responses, and conversation history
 */
const RESERVE_TOKENS = {
  system: 1000,      // System prompt
  user: 500,         // User query
  response: 2000,    // Response buffer
  conversation: 2000  // Conversation history
};

/**
 * Calculate available tokens for RAG context
 */
export function calculateAvailableTokens(model: string): number {
  const maxTokens = MAX_CONTEXT_TOKENS[model] || MAX_CONTEXT_TOKENS['gpt-5.1'];
  const reserved = Object.values(RESERVE_TOKENS).reduce((a, b) => a + b, 0);
  return maxTokens - reserved;
}

/**
 * Get Gemini-specific reserved tokens
 * Gemini models have different overhead for system prompts and response buffers
 */
export function getGeminiReservedTokens(): number {
  // Gemini reserves: system instruction, response buffer, safety margin
  return 5000; // Conservative estimate for Gemini overhead
}

/**
 * Count tokens in text
 * Uses estimation: ~4 characters per token (conservative estimate)
 * For more accurate counting, install tiktoken or gpt-tokenizer
 */
export function countTokens(text: string): number {
  if (!text) return 0;
  
  // Try to use tiktoken if available
  try {
    // Dynamic import to avoid breaking if not installed
    const { encoding_for_model } = require('tiktoken');
    const encoding = encoding_for_model('gpt-4');
    return encoding.encode(text).length;
  } catch (error) {
    // Fallback: estimate based on character count
    // Average: ~4 characters per token for English text
    // More conservative: 3.5 chars per token for legal/technical text
    return Math.ceil(text.length / 3.5);
  }
}

/**
 * Build chunk text with metadata
 */
function buildChunkText(chunk: SearchResult): string {
  const parts: string[] = [];
  
  if (chunk.original_file_name) {
    parts.push(`Document: ${chunk.original_file_name}`);
  }
  if (chunk.page_number !== undefined && chunk.page_number !== null) {
    parts.push(`Page: ${chunk.page_number}`);
  }
  if (chunk.section_title) {
    parts.push(`Section: ${chunk.section_title}`);
  }
  if (chunk.clause_number) {
    parts.push(`Clause: ${chunk.clause_number}`);
  }
  
  parts.push(chunk.text || '');
  
  return parts.join('\n');
}

/**
 * Build context block from chunks
 * Note: No internal citation numbers - only real document metadata (page numbers, sections, etc.)
 */
function buildContextBlock(chunks: SearchResult[]): string {
  return chunks
    .map((chunk) => {
      // buildChunkText already includes document metadata (name, page, section, clause)
      return buildChunkText(chunk);
    })
    .join('\n\n');
}

/**
 * Select chunks for LLM based on token limits
 */
export function selectChunksForLLM(
  chunks: SearchResult[],
  model: string,
  userQuery: string,
  conversationHistory?: Array<{ type: string; content: string }>
): {
  selectedChunks: SearchResult[];
  totalTokens: number;
  truncated: boolean;
} {
  const availableTokens = calculateAvailableTokens(model);
  
  // Count tokens for non-chunk content
  const systemTokens = countTokens(RAG_SYSTEM_PROMPT);
  const queryTokens = countTokens(userQuery);
  const historyTokens = conversationHistory 
    ? conversationHistory.reduce((sum, msg) => sum + countTokens(msg.content), 0)
    : 0;
  
  const usedTokens = systemTokens + queryTokens + historyTokens;
  const chunkTokensAvailable = availableTokens - usedTokens - 500; // Safety margin

  logger.info('📊 Context window analysis:', {
    model,
    availableTokens,
    systemTokens,
    queryTokens,
    historyTokens,
    usedTokens,
    chunkTokensAvailable,
    totalChunks: chunks.length
  });

  // Select chunks up to token limit
  const selectedChunks: SearchResult[] = [];
  let totalChunkTokens = 0;
  let truncated = false;

  for (const chunk of chunks) {
    const chunkText = buildChunkText(chunk);
    const chunkTokens = countTokens(chunkText);
    
    if (totalChunkTokens + chunkTokens <= chunkTokensAvailable) {
      selectedChunks.push(chunk);
      totalChunkTokens += chunkTokens;
    } else {
      truncated = true;
      break;
    }
  }

  logger.info('✅ Chunk selection complete:', {
    selected: selectedChunks.length,
    total: chunks.length,
    truncated,
    chunkTokens: totalChunkTokens,
    totalTokens: usedTokens + totalChunkTokens
  });

  return {
    selectedChunks,
    totalTokens: usedTokens + totalChunkTokens,
    truncated
  };
}

/**
 * Summarize a single document
 */
async function summarizeDocument(text: string, query: string): Promise<string> {
  try {
    const service = await getAIService();
    
    const summaryPrompt = `Summarize the following document text, focusing on information relevant to the query: "${query}"

Document text:
${text.substring(0, 8000)}${text.length > 8000 ? '...' : ''}

Provide a concise summary (200-300 words) highlighting information relevant to the query.`;

    const response = await service.chat([
      { role: 'user', content: summaryPrompt }
    ], {
      maxTokens: 500,
      temperature: 0.3
    });

    return response.text || `[Summary of document relevant to: ${query}]`;
  } catch (error) {
    logger.error('Error summarizing document:', error);
    return `[Summary of document relevant to: ${query}]`;
  }
}

/**
 * Summarize multiple chunks
 */
async function summarizeChunks(
  chunks: SearchResult[],
  query: string
): Promise<string> {
  // Group chunks by document
  const docGroups = new Map<string, SearchResult[]>();
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docGroups.has(docId)) {
      docGroups.set(docId, []);
    }
    docGroups.get(docId)!.push(chunk);
  }

  // Summarize each document
  const summaries: string[] = [];
  for (const [docId, docChunks] of docGroups) {
    const docText = docChunks.map(c => c.text || '').join('\n\n');
    const docName = docChunks[0]?.original_file_name || docId;
    const summary = await summarizeDocument(docText, query);
    summaries.push(`Document: ${docName} (${docId})\n${summary}`);
  }

  return summaries.join('\n\n---\n\n');
}

/**
 * Get answer types for chunks (if available from diversity analysis)
 */
function getChunkAnswerTypes(
  chunk: SearchResult,
  answerTypeMap?: Map<string, AnswerTypeCategory[]>
): AnswerTypeCategory[] {
  if (!answerTypeMap || !chunk.doc_id) return [];
  return answerTypeMap.get(chunk.doc_id) || [];
}

/**
 * Select chunks with hybrid approach ensuring answer type diversity
 * Industry-standard approach: Top chunks full + summarize remaining
 */
export async function selectChunksWithHybridApproach(
  chunks: SearchResult[],
  model: string,
  userQuery: string,
  answerTypeMap?: Map<string, AnswerTypeCategory[]>, // doc_id -> answer types
  conversationHistory?: Array<{ type: string; content: string }>,
  threshold: number = 20 // Use hybrid when chunks > threshold
): Promise<{
  context: string;
  method: 'full' | 'hybrid' | 'summarized';
  selectedChunks: SearchResult[];
  summarizedChunks: SearchResult[];
  answerTypeCoverage: Map<AnswerTypeCategory, boolean>;
}> {
  const availableTokens = calculateAvailableTokens(model);
  
  // Count tokens for non-chunk content
  const systemTokens = countTokens(RAG_SYSTEM_PROMPT);
  const queryTokens = countTokens(userQuery);
  const historyTokens = conversationHistory 
    ? conversationHistory.reduce((sum, msg) => sum + countTokens(msg.content), 0)
    : 0;
  
  const usedTokens = systemTokens + queryTokens + historyTokens;
  const chunkTokensAvailable = availableTokens - usedTokens - 500; // Safety margin

  // Check how many chunks fit in context window
  const { selectedChunks: allChunksFit, truncated } = selectChunksForLLM(
    chunks,
    model,
    userQuery,
    conversationHistory
  );

  // Use hybrid approach when chunks > threshold or multiple answer types detected
  const uniqueAnswerTypes = answerTypeMap 
    ? new Set(Array.from(answerTypeMap.values()).flat())
    : new Set<AnswerTypeCategory>();
  const hasMultipleAnswerTypes = uniqueAnswerTypes.size > 1;
  
  // CRITICAL: ALWAYS use hybrid if we have more chunks than threshold
  // This ensures we never lose information from chunks beyond the top N
  // Even if chunks fit in tokens, we want to summarize lower-scoring ones for comprehensive answers
  const shouldUseHybrid = chunks.length > threshold || hasMultipleAnswerTypes;

  // Only use full context if ALL chunks fit AND we're below threshold AND no multiple answer types
  if (!shouldUseHybrid && !truncated && allChunksFit.length === chunks.length) {
    logger.info('✅ All chunks fit in context window and below threshold, using full context');
    const answerTypeCoverage = new Map<AnswerTypeCategory, boolean>();
    if (answerTypeMap) {
      for (const [docId, types] of answerTypeMap.entries()) {
        types.forEach(type => answerTypeCoverage.set(type, true));
      }
    }
    return {
      context: buildContextBlock(allChunksFit),
      method: 'full',
      selectedChunks: allChunksFit,
      summarizedChunks: [],
      answerTypeCoverage
    };
  }

  if (!shouldUseHybrid && !truncated) {
    // Simple case: just use selected chunks (only when chunks <= threshold AND all fit)
    logger.info('✅ Using simple selection - all chunks fit and below threshold');
    const answerTypeCoverage = new Map<AnswerTypeCategory, boolean>();
    if (answerTypeMap) {
      for (const chunk of allChunksFit) {
        const types = getChunkAnswerTypes(chunk, answerTypeMap);
        types.forEach(type => answerTypeCoverage.set(type, true));
      }
    }
    return {
      context: buildContextBlock(allChunksFit),
      method: 'full',
      selectedChunks: allChunksFit,
      summarizedChunks: [],
      answerTypeCoverage
    };
  }

  logger.info('📦 Using hybrid approach: top chunks full + summarized rest', {
    totalChunks: chunks.length,
    threshold,
    hasMultipleAnswerTypes,
    uniqueAnswerTypes: Array.from(uniqueAnswerTypes),
    truncated
  });

  // Phase 1: Ensure at least one chunk from each answer type
  const selectedChunks: SearchResult[] = [];
  const selectedDocIds = new Set<string>();
  const answerTypeCoverage = new Map<AnswerTypeCategory, boolean>();
  let totalChunkTokens = 0;

  if (hasMultipleAnswerTypes && answerTypeMap) {
    // Group chunks by answer type
    const chunksByAnswerType = new Map<AnswerTypeCategory, SearchResult[]>();
    for (const chunk of chunks) {
      const types = getChunkAnswerTypes(chunk, answerTypeMap);
      for (const type of types) {
        if (!chunksByAnswerType.has(type)) {
          chunksByAnswerType.set(type, []);
        }
        chunksByAnswerType.get(type)!.push(chunk);
      }
    }

    // Select top chunk from each answer type
    for (const [answerType, typeChunks] of chunksByAnswerType.entries()) {
      if (answerTypeCoverage.has(answerType)) continue; // Already covered
      
      // Sort by score and select top chunk
      const sortedChunks = typeChunks.sort((a, b) => (b.score || 0) - (a.score || 0));
      const topChunk = sortedChunks[0];
      
      if (topChunk && !selectedDocIds.has(topChunk.doc_id || '')) {
        const chunkText = buildChunkText(topChunk);
        const chunkTokens = countTokens(chunkText);
        
        if (totalChunkTokens + chunkTokens <= chunkTokensAvailable) {
          selectedChunks.push(topChunk);
          selectedDocIds.add(topChunk.doc_id || '');
          answerTypeCoverage.set(answerType, true);
          totalChunkTokens += chunkTokens;
          
          logger.debug('✅ Selected chunk for answer type:', {
            answerType,
            docId: topChunk.doc_id,
            docName: topChunk.original_file_name,
            chunkScore: topChunk.score
          });
        }
      }
    }
  }

  // Phase 2: Fill remaining slots with highest scoring chunks
  const remainingChunks = chunks
    .filter(c => !selectedChunks.some(sc => sc.chunk_id === c.chunk_id))
    .sort((a, b) => (b.score || 0) - (a.score || 0));

  for (const chunk of remainingChunks) {
    const chunkText = buildChunkText(chunk);
    const chunkTokens = countTokens(chunkText);
    
    if (totalChunkTokens + chunkTokens <= chunkTokensAvailable) {
      selectedChunks.push(chunk);
      totalChunkTokens += chunkTokens;
      
      // Track answer types
      const types = getChunkAnswerTypes(chunk, answerTypeMap);
      types.forEach(type => answerTypeCoverage.set(type, true));
    } else {
      break; // Can't fit more
    }
  }

  // Phase 3: Summarize remaining chunks grouped by answer type
  const chunksToSummarize = chunks.filter(c => 
    !selectedChunks.some(sc => sc.chunk_id === c.chunk_id)
  );

  let summaryContext = '';
  if (chunksToSummarize.length > 0) {
    logger.info('📝 Summarizing remaining chunks:', {
      chunksToSummarize: chunksToSummarize.length,
      selectedChunks: selectedChunks.length
    });

    if (hasMultipleAnswerTypes && answerTypeMap) {
      // Group by answer type for better summaries
      const summarizeByAnswerType = new Map<AnswerTypeCategory, SearchResult[]>();
      for (const chunk of chunksToSummarize) {
        const types = getChunkAnswerTypes(chunk, answerTypeMap);
        if (types.length === 0) {
          // Chunks without answer types go to a general category
          const generalType: AnswerTypeCategory = 'general_information';
          if (!summarizeByAnswerType.has(generalType)) {
            summarizeByAnswerType.set(generalType, []);
          }
          summarizeByAnswerType.get(generalType)!.push(chunk);
        } else {
          // Add to first answer type (chunks can have multiple types)
          const primaryType = types[0];
          if (!summarizeByAnswerType.has(primaryType)) {
            summarizeByAnswerType.set(primaryType, []);
          }
          summarizeByAnswerType.get(primaryType)!.push(chunk);
        }
      }

      // Summarize each answer type group
      const summarySections: string[] = [];
      for (const [answerType, typeChunks] of summarizeByAnswerType.entries()) {
        if (typeChunks.length === 0) continue;
        
        const typeSummary = await summarizeChunks(typeChunks, userQuery);
        const typeLabel = answerType.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        summarySections.push(`## ${typeLabel} Summary (${typeChunks.length} additional documents)\n${typeSummary}`);
        
        // Mark answer type as covered
        answerTypeCoverage.set(answerType, true);
      }

      summaryContext = '\n\n' + summarySections.join('\n\n---\n\n');
    } else {
      // Simple summarization when no answer types
      const summary = await summarizeChunks(chunksToSummarize, userQuery);
      summaryContext = `\n\n## Additional Documents Summary (${chunksToSummarize.length} more documents):\n${summary}`;
    }
  }

  const fullContext = buildContextBlock(selectedChunks);
  const finalContext = fullContext + summaryContext;

  logger.info('✅ Hybrid approach complete:', {
    selectedChunks: selectedChunks.length,
    summarizedChunks: chunksToSummarize.length,
    answerTypeCoverage: Array.from(answerTypeCoverage.entries()).map(([type, covered]) => ({
      type,
      covered
    })),
    totalTokens: totalChunkTokens + countTokens(summaryContext)
  });

  return {
    context: finalContext,
    method: chunksToSummarize.length > 0 ? 'hybrid' : 'full',
    selectedChunks,
    summarizedChunks: chunksToSummarize,
    answerTypeCoverage
  };
}

/**
 * Handle very large document sets with summarization
 * @deprecated Use selectChunksWithHybridApproach instead
 */
export async function handleLargeDocumentSet(
  chunks: SearchResult[],
  model: string,
  userQuery: string
): Promise<{
  context: string;
  method: 'full' | 'summarized' | 'hybrid';
}> {
  const result = await selectChunksWithHybridApproach(
    chunks,
    model,
    userQuery,
    undefined, // No answer type map
    undefined, // No conversation history
    50 // Threshold
  );

  return {
    context: result.context,
    method: result.method
  };
}

