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
 * Updated December 2024: GPT-5.1 now supports 400k context window
 */
const MAX_CONTEXT_TOKENS: Record<string, number> = {
  'gpt-5.1': 400000,  // Updated: 400k context window (was 128k)
  'gpt-5-latest': 400000,  // Updated: 400k context window
  'gpt-4o': 128000,
  'gpt-4o-mini': 128000,
  'gpt-4-turbo': 128000,
  'gpt-4': 8192,
  'gpt-3.5-turbo': 16385,
  'claude-3-opus': 200000,
  'claude-3-sonnet': 200000,
  'claude-3-haiku': 200000,
  'claude-3-5-sonnet': 200000,
  'claude-3-5-sonnet-20241022': 200000,
  'claude-sonnet-4-5': 200000, // Claude 4.5 Sonnet (200k tokens)
  // Gemini models (official specs from Google Cloud docs)
  'gemini-3-pro-preview': 2000000,  // 2M tokens (Gemini 3 Pro)
  'gemini-2.5-pro': 1048576,         // 1,048,576 tokens (1M) - Official: Maximum input tokens per Google Cloud docs
  'gemini-3-flash-preview': 1048576,       // 1,048,576 tokens (1M) - Official: Maximum input tokens per Google Cloud docs
  'gemini-2.0-flash-exp': 1000000,   // 1M tokens (Gemini 2.0 Flash experimental)
  'gemini-2.0-flash': 1000000,      // 1M tokens (Gemini 2.0 Flash stable)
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
 * Select appropriate model based on token count
 * Updated December 2024: GPT-5.1 now supports 400k context, so we use it up to 350k (safety margin)
 * - If tokens <= 350k → use GPT-5.1 (400k context, cheaper input pricing)
 * - If tokens > 350k → use Claude 4.5 Sonnet or Gemini (for mega-context)
 * This works regardless of the current AI_TYPE setting
 * 
 * @param messages - Chat messages to count tokens from
 * @param currentModel - Current model being used
 * @returns Model selection with adapter type, model name, and switch status
 */
export function selectModelByTokenCount(
  messages: Array<{ content: string }>,
  currentModel?: string
): { 
  adapterType: 'gpt' | 'claude' | 'current';
  model: string; 
  tokenCount: number; 
  switched: boolean;
  reason?: string;
} {
  // Count total tokens in messages
  let totalTokens = 0;
  for (const msg of messages) {
    if (msg.content) {
      totalTokens += countTokens(msg.content);
    }
  }

  // Updated thresholds (December 2024)
  // GPT-5.1 now has 400k context, so we use it up to 350k (safety margin)
  const GPT_51_MAX_SAFE = 350000;  // 350k tokens (safety margin for 400k context)
  const CLAUDE_THRESHOLD = 350000;  // 350k tokens - switch to Claude/Gemini beyond this
  
  // Model names
  const GPT_51_MODEL = 'gpt-5.1';
  const CLAUDE_45_SONNET_MODEL = 'claude-sonnet-4-5';
  
  // Check current model type
  const isCurrentlyGPT = currentModel?.includes('gpt-') || currentModel === GPT_51_MODEL;
  const isCurrentlyClaude = currentModel?.includes('claude-') || currentModel?.includes('claude-sonnet-4-5');
  
  // Decision logic
  if (totalTokens > CLAUDE_THRESHOLD) {
    // Tokens > 350k → use Claude 4.5 Sonnet (200k context) or consider Gemini for mega-context
    // Note: For truly massive contexts (>400k), consider Gemini 2.5 Pro (1M context)
    if (!isCurrentlyClaude) {
      logger.info('🔄 Input tokens exceed 350k, switching to Claude 4.5 Sonnet (200k context window):', {
        inputTokenCount: totalTokens,
        currentModel,
        newModel: CLAUDE_45_SONNET_MODEL,
        threshold: CLAUDE_THRESHOLD,
        note: 'For contexts >400k, consider Gemini 2.5 Pro (1M context)'
      });
      
      return {
        adapterType: 'claude',
        model: CLAUDE_45_SONNET_MODEL,
        tokenCount: totalTokens,
        switched: true,
        reason: `Tokens (${totalTokens}) exceed 350k threshold, using Claude 4.5 Sonnet (200k context). For >400k, consider Gemini 2.5 Pro.`
      };
    } else {
      // Already using Claude, no switch needed
      return {
        adapterType: 'current',
        model: currentModel || CLAUDE_45_SONNET_MODEL,
        tokenCount: totalTokens,
        switched: false
      };
    }
  } else {
    // Tokens <= 350k → use GPT-5.1 (400k context, cheaper input pricing)
    if (!isCurrentlyGPT) {
      logger.info('🔄 Switching to GPT-5.1 (400k context window, optimized pricing):', {
        inputTokenCount: totalTokens,
        currentModel,
        newModel: GPT_51_MODEL,
        maxSafeTokens: GPT_51_MAX_SAFE,
        reason: 'GPT-5.1 has 400k context and 50% cheaper input pricing than previous estimates'
      });
      
      return {
        adapterType: 'gpt',
        model: GPT_51_MODEL,
        tokenCount: totalTokens,
        switched: true,
        reason: `Tokens (${totalTokens}) within GPT-5.1 400k context limit, using GPT-5.1 for cost optimization`
      };
    } else {
      // Already using GPT, no switch needed
      return {
        adapterType: 'current',
        model: currentModel || GPT_51_MODEL,
        tokenCount: totalTokens,
        switched: false
      };
    }
  }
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
 * Trim messages to fit within token budget
 * Keeps system message and recent messages, prioritizing most recent
 * @param messages - Array of chat messages
 * @param maxTokens - Maximum tokens allowed
 * @param model - Model name for context window lookup
 * @returns Trimmed messages array
 */
export function trimMessagesToTokenBudget(
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  model?: string
): Array<{ role: string; content: string }> {
  if (messages.length === 0) return [];
  
  // Always keep system message if present
  const systemMessage = messages.find(m => m.role === 'system');
  const otherMessages = messages.filter(m => m.role !== 'system');
  
  const systemTokens = systemMessage ? countTokens(systemMessage.content) : 0;
  const availableTokens = maxTokens - systemTokens - 500; // Reserve 500 for overhead
  
  if (availableTokens <= 0) {
    logger.warn('⚠️ System message alone exceeds token budget, keeping only system message');
    return systemMessage ? [systemMessage] : [];
  }
  
  // Start from most recent messages and work backwards
  const trimmed: Array<{ role: string; content: string }> = systemMessage ? [systemMessage] : [];
  let usedTokens = 0;
  
  for (let i = otherMessages.length - 1; i >= 0; i--) {
    const msg = otherMessages[i];
    const msgTokens = countTokens(msg.content);
    
    if (usedTokens + msgTokens <= availableTokens) {
      trimmed.push(msg);
      usedTokens += msgTokens;
    } else {
      logger.info('📊 Trimmed messages to fit token budget:', {
        originalCount: messages.length,
        trimmedCount: trimmed.length,
        usedTokens,
        maxTokens,
        model
      });
      break;
    }
  }
  
  // Reverse to maintain chronological order (oldest to newest)
  if (systemMessage) {
    return [systemMessage, ...trimmed.slice(1).reverse()];
  }
  return trimmed.reverse();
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

