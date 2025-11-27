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
  const maxTokens = MAX_CONTEXT_TOKENS[model] || MAX_CONTEXT_TOKENS['gpt-5-latest'];
  const reserved = Object.values(RESERVE_TOKENS).reduce((a, b) => a + b, 0);
  return maxTokens - reserved;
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
 */
function buildContextBlock(chunks: SearchResult[]): string {
  return chunks
    .map((chunk, index) => {
      const chunkText = buildChunkText(chunk);
      const score = chunk.score !== undefined ? ` score=${chunk.score.toFixed(2)}` : '';
      const docId = chunk.doc_id ? ` doc_id=${chunk.doc_id}` : '';
      return `[#${index + 1}${score}${docId}]\n${chunkText}`;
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
 * Handle very large document sets with summarization
 */
export async function handleLargeDocumentSet(
  chunks: SearchResult[],
  model: string,
  userQuery: string
): Promise<{
  context: string;
  method: 'full' | 'summarized' | 'hybrid';
}> {
  const availableTokens = calculateAvailableTokens(model);
  const { selectedChunks, totalTokens, truncated } = selectChunksForLLM(
    chunks,
    model,
    userQuery
  );

  // If all chunks fit, use full context
  if (!truncated && selectedChunks.length === chunks.length) {
    return {
      context: buildContextBlock(selectedChunks),
      method: 'full'
    };
  }

  // If too many chunks, use hybrid approach
  if (chunks.length > 50) {
    logger.info('📦 Using hybrid approach: top chunks + summarized rest');
    
    // Strategy: Top 20 chunks full + summarize rest
    const topChunks = chunks.slice(0, 20);
    const remainingChunks = chunks.slice(20);
    
    // Summarize remaining chunks
    const summary = await summarizeChunks(remainingChunks, userQuery);
    
    const fullContext = buildContextBlock(topChunks);
    const summaryContext = `\n\n## Additional Documents Summary (${remainingChunks.length} more documents):\n${summary}`;
    
    return {
      context: fullContext + summaryContext,
      method: 'hybrid'
    };
  }

  // If chunks are just too long, summarize all
  logger.info('📦 Using summarized approach: all chunks summarized');
  const summary = await summarizeChunks(chunks, userQuery);
  return {
    context: `## Document Summaries (${chunks.length} documents):\n${summary}`,
    method: 'summarized'
  };
}

