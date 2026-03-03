/**
 * RAG Context Preparation Service
 * 
 * Processes chunks from OpenSearch before sending to LLM.
 * For large chunks (>250-300 tokens), extracts relevant snippets around keywords/entities,
 * reducing token usage while preserving critical context.
 */

import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import { PreparedTextSnippet, PreparedRagContext } from '../types/ragContextPreparation';
import { countTokens } from '../utils/contextWindowManager';
import logger from '../utils/logger';
import { chat } from './aiService';
import { generateCacheKey, isCacheValid } from './ragCacheService';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { formatChunksAsMarkdown } from './markdownContextFormatter';

/**
 * Configuration Constants
 */
const LARGE_CHUNK_TOKEN_THRESHOLD = parseInt(
  process.env.RAG_CHUNK_TOKEN_THRESHOLD || '250',
  10
);
const CONTEXT_WINDOW_SIZE = parseInt(
  process.env.RAG_CONTEXT_WINDOW_SIZE || '400',
  10
);
const WINDOW_MERGE_THRESHOLD = parseInt(
  process.env.RAG_WINDOW_MERGE_THRESHOLD || '50',
  10
);
const MAX_TOTAL_TOKENS = 180000; // Safety margin for Claude's 200K limit

/**
 * Cache for extracted keywords (in-memory)
 * Key: normalized query text
 * Value: extracted keywords array
 */
const keywordCache = new Map<string, { keywords: string[]; timestamp: Date }>();
const KEYWORD_CACHE_TTL = 3600000; // 1 hour

/**
 * Normalize keyword for matching
 */
function normalizeKeyword(keyword: string): string {
  if (!keyword) return '';
  return keyword.trim().toLowerCase();
}

/**
 * Interface for keyword match with position
 */
interface KeywordMatch {
  keyword: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Interface for text window
 */
interface TextWindow {
  startIndex: number;
  endIndex: number;
}

/**
 * Main entry point: Prepare RAG context from chunks
 */
export async function prepareRagContext(
  chunks: SearchResult[],
  userQuery: string,
  querySpec?: QuerySpec
): Promise<PreparedRagContext> {
  if (!chunks || chunks.length === 0) {
    logger.warn('⚠️ No chunks provided to prepareRagContext');
    return {
      textSnippets: [],
      uniqueDocumentUrls: new Set()
    };
  }

  // ── Phase 3: Markdown Context Format (NEW) ──────────────────────────
  // When enabled, format all chunks as structured Markdown (###/####) in addition
  // to the standard textSnippets processing. The markdownContext is consumed by:
  //   - CRAG Gatekeeper (Phase 4) for binary YES/NO relevance classification
  //   - Root model (Phase 5) for citation-grounded response generation
  // The textSnippets path is preserved for Master-Slave exhaustive fallback.
  let markdownContext: string | undefined;
  let chunkIndexMap: Map<number, string> | undefined;
  if (FEATURE_FLAGS.ENABLE_MARKDOWN_CONTEXT_FORMAT) {
    const mdResult = formatChunksAsMarkdown(chunks, querySpec);
    markdownContext = mdResult.markdownContext;
    chunkIndexMap = mdResult.chunkIndexMap;
  }
  // ── End Phase 3 ─────────────────────────────────────────────────────────

  // Extract keywords using LLM (with caching)
  const keywords = await extractKeywordsWithLLM(userQuery, querySpec);

  logger.info('🔧 Starting RAG context preparation:', {
    chunkCount: chunks.length,
    keywordCount: keywords.length,
    keywords: keywords.slice(0, 10) // Log first 10 keywords
  });

  // Process chunks - only extract text snippets and S3 URLs
  const textSnippets: PreparedTextSnippet[] = [];
  const uniqueDocumentUrls = new Set<string>();
  let originalTokens = 0;
  let reducedTokens = 0;

  // Process chunks sequentially to avoid overwhelming the system
  // But use Promise.all for parallel processing with concurrency limit
  const CONCURRENCY_LIMIT = 10;
  for (let i = 0; i < chunks.length; i += CONCURRENCY_LIMIT) {
    const batch = chunks.slice(i, i + CONCURRENCY_LIMIT);
    const batchResults = await Promise.all(
      batch.map((chunk, batchIndex) => processChunkForSnippet(chunk, keywords, i + batchIndex))
    );

    for (const result of batchResults) {
      if (result) {
        textSnippets.push(result.snippet);
        originalTokens += result.originalTokens;
        reducedTokens += result.reducedTokens;

        // Track unique document URLs
        if (result.snippet.s3Url) {
          uniqueDocumentUrls.add(result.snippet.s3Url);
        }
      }
    }
  }

  // Calculate total tokens
  const totalTokens = textSnippets.reduce((sum, snippet) => {
    return sum + countTokens(snippet.text);
  }, 0);

  // Calculate reduction stats
  const reductionPercentage = originalTokens > 0
    ? ((originalTokens - reducedTokens) / originalTokens) * 100
    : 0;

  const stats = {
    originalTokens,
    reducedTokens,
    reductionPercentage: Math.round(reductionPercentage * 100) / 100
  };

  logger.info('✅ RAG context preparation complete:', {
    originalChunkCount: chunks.length,
    processedChunkCount: textSnippets.length,
    uniqueDocumentUrls: uniqueDocumentUrls.size,
    totalTokens,
    reductionStats: stats
  });

  // Warn if total tokens still exceed limit
  if (totalTokens > MAX_TOTAL_TOKENS) {
    logger.warn(`⚠️ Total tokens (${totalTokens}) still exceed safety limit (${MAX_TOTAL_TOKENS}) after processing`);
  }

  return {
    textSnippets,
    uniqueDocumentUrls,
    totalTokens,
    originalChunkCount: chunks.length,
    processedChunkCount: textSnippets.length,
    reductionStats: stats,
    // Phase 3 fields — present when ENABLE_MARKDOWN_CONTEXT_FORMAT is true
    markdownContext,
    chunkIndexMap,
  };
}

/**
 * Process a single chunk and return only text snippet with reference to original chunk
 * Returns null if chunk should be skipped
 */
async function processChunkForSnippet(
  chunk: SearchResult,
  keywords: string[],
  originalChunkIndex: number
): Promise<{
  snippet: PreparedTextSnippet;
  originalTokens: number;
  reducedTokens: number;
} | null> {
  try {
    // Skip empty chunks
    if (!chunk.text || chunk.text.trim().length === 0) {
      logger.debug(`⚠️ Skipping empty chunk: ${chunk.chunk_id}`);
      return null;
    }

    const originalText = chunk.text;
    const originalTokens = countTokens(originalText);

    // If chunk is small, use whole text
    let processedText: string;
    if (originalTokens <= LARGE_CHUNK_TOKEN_THRESHOLD) {
      processedText = originalText;
    } else {
      // Large chunk: extract relevant snippets
      processedText = extractRelevantSnippet(originalText, keywords);
    }

    const reducedTokens = countTokens(processedText);

    return {
      snippet: {
        text: processedText,
        originalChunkIndex,
        s3Url: chunk.s3_url
      },
      originalTokens,
      reducedTokens
    };
  } catch (error: any) {
    logger.error(`❌ Error processing chunk ${chunk.chunk_id}:`, error);
    // On error, return whole chunk as fallback
    return {
      snippet: {
        text: chunk.text,
        originalChunkIndex,
        s3Url: chunk.s3_url
      },
      originalTokens: countTokens(chunk.text),
      reducedTokens: countTokens(chunk.text)
    };
  }
}

/**
 * Extract relevant snippet from large chunk text
 * Searches for keywords and extracts context windows around them
 */
function extractRelevantSnippet(text: string, keywords: string[]): string {
  if (!keywords || keywords.length === 0) {
    // No keywords: use whole chunk (safest fallback)
    return text;
  }

  // Find all keyword matches
  const matches = findKeywordMatches(text, keywords);

  if (matches.length === 0) {
    // No matches found: use whole chunk (safest fallback)
    logger.debug('⚠️ No keyword matches found in chunk, using whole text');
    return text;
  }

  // Extract context windows around matches
  const windows = extractContextWindows(text, matches);

  // Merge overlapping windows
  const mergedWindows = mergeOverlappingWindows(windows);

  // Extract snippets from merged windows
  const snippets = mergedWindows.map(window => {
    return text.substring(window.startIndex, window.endIndex);
  });

  // Join snippets with ellipsis if there are gaps
  const result = snippets.join(' ... ');

  // If result is longer than original (shouldn't happen), use original
  if (result.length > text.length) {
    logger.warn('⚠️ Extracted snippet is longer than original, using original');
    return text;
  }

  return result;
}

/**
 * Find all keyword matches in text with positions
 * Case-insensitive matching with word boundaries where appropriate
 */
function findKeywordMatches(text: string, keywords: string[]): KeywordMatch[] {
  const matches: KeywordMatch[] = [];
  const lowerText = text.toLowerCase();

  for (const keyword of keywords) {
    if (!keyword || keyword.trim().length === 0) continue;

    const normalizedKeyword = normalizeKeyword(keyword);
    const escapedKeyword = escapeRegex(normalizedKeyword);

    // Try exact match first (case-insensitive)
    let regex: RegExp;

    // For identifiers (contain digits), use word boundaries
    if (/\d/.test(keyword)) {
      regex = new RegExp(`\\b${escapedKeyword}\\b`, 'gi');
    } else {
      // For words/phrases, use word boundaries for single words, but not for phrases
      if (normalizedKeyword.includes(' ')) {
        // Phrase: escape and match as-is
        regex = new RegExp(escapedKeyword.replace(/\s+/g, '\\s+'), 'gi');
      } else {
        // Single word: use word boundaries
        regex = new RegExp(`\\b${escapedKeyword}\\b`, 'gi');
      }
    }

    let match;
    while ((match = regex.exec(text)) !== null) {
      matches.push({
        keyword: keyword,
        startIndex: match.index,
        endIndex: match.index + match[0].length
      });
    }
  }

  // Sort by start index
  matches.sort((a, b) => a.startIndex - b.startIndex);

  return matches;
}

/**
 * Escape special regex characters
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract context windows around keyword matches
 * Creates windows of CONTEXT_WINDOW_SIZE chars before and after each match
 */
function extractContextWindows(
  text: string,
  matches: KeywordMatch[]
): TextWindow[] {
  const windows: TextWindow[] = [];

  for (const match of matches) {
    const startIndex = Math.max(0, match.startIndex - CONTEXT_WINDOW_SIZE);
    const endIndex = Math.min(
      text.length,
      match.endIndex + CONTEXT_WINDOW_SIZE
    );

    windows.push({
      startIndex,
      endIndex
    });
  }

  return windows;
}

/**
 * Merge overlapping or adjacent windows
 * Windows within WINDOW_MERGE_THRESHOLD chars are merged
 */
function mergeOverlappingWindows(windows: TextWindow[]): TextWindow[] {
  if (windows.length === 0) return [];
  if (windows.length === 1) return windows;

  // Sort by start index
  const sorted = [...windows].sort((a, b) => a.startIndex - b.startIndex);

  const merged: TextWindow[] = [];
  let current = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];

    // Check if windows overlap or are close enough to merge
    // Merge if next window starts before or within merge threshold of current end
    if (next.startIndex <= current.endIndex + WINDOW_MERGE_THRESHOLD) {
      // Merge: extend current window to include next
      current = {
        startIndex: current.startIndex,
        endIndex: Math.max(current.endIndex, next.endIndex)
      };
    } else {
      // No overlap: save current and start new
      merged.push(current);
      current = next;
    }
  }

  // Don't forget the last window
  merged.push(current);

  return merged;
}

/**
 * Extract keywords/entities/identifiers from query using LLM
 * Uses caching to avoid repeated LLM calls for the same query
 */
async function extractKeywordsWithLLM(
  userQuery: string,
  querySpec?: QuerySpec
): Promise<string[]> {
  if (!userQuery || userQuery.trim().length === 0) {
    return [];
  }

  // Create cache key from query (normalized)
  const cacheKey = generateCacheKey('rag_keywords', {
    query: userQuery.trim().toLowerCase(),
    hasQuerySpec: !!querySpec,
    exactIdentifiers: (querySpec?.exactIdentifiers?.join(',') || ''),
    parties: (querySpec?.parties?.join(',') || '')
  });

  // Check cache first
  const cached = keywordCache.get(cacheKey);
  if (cached && isCacheValid(cached.timestamp, KEYWORD_CACHE_TTL)) {
    logger.debug('✅ Using cached keywords for query:', {
      query: userQuery.substring(0, 50),
      keywordCount: cached.keywords.length
    });
    return cached.keywords;
  }

  // Build prompt for LLM extraction - Deep semantic understanding
  const systemPrompt = `You are an expert at deep semantic analysis of queries. Think like a human brain would when searching through documents.

Your task is to understand the USER'S INTENT and extract ALL semantic concepts, entities, identifiers, and searchable patterns that would help locate relevant sections in document chunks.

**Think Deeply About:**
1. **What is the user REALLY asking for?** - Understand the intent, not just explicit mentions
2. **What would appear in relevant chunks?** - Think about what text patterns would indicate relevance
3. **What are the implicit concepts?** - Even if not explicitly stated, what concepts are implied?

**What to Extract (Comprehensive List):**

**A. Explicit Identifiers & Codes:**
- Unique codes: "MS16995-10B", "SEA201113A", "PO2205000065"
- Invoice numbers, PO numbers, case numbers, reference numbers
- Extract EXACTLY as written (preserve case, hyphens, colons, etc.)

**B. Entity Names:**
- Company names, person names, party names
- Organizations, institutions, legal entities
- Example: "SE-A ELECTRONICS", "ASSURED Components"

**C. Document Types & Categories:**
- Explicit: "invoice", "contract", "purchase order", "agreement"
- Implicit: If user asks "find all invoices", extract "invoice" AND related terms like "invoice number", "billing", "payment"
- Think about variations: "PO" → also extract "purchase order", "purchase", "order"

**D. Temporal Concepts (Dates, Years, Time Periods):**
- Explicit dates: "2022", "2023-01-15", "January 2022"
- Implicit time references: "last year" → extract year patterns
- Date formats that might appear: "2022", "2022-01", "01/2022", "Jan 2022"
- If user asks "invoices for 2022", extract: "2022", "invoice", AND patterns like "2022" that might appear in dates

**E. Semantic Concepts & Related Terms:**
- If query mentions "invoice", also think: "invoice number", "billing", "payment", "amount", "total"
- If query mentions "delivery", think: "delivery date", "shipped", "shipment", "FOB", "FCA"
- If query mentions "payment", think: "payment terms", "NET 30", "due date", "amount"
- Think about what RELATED terms would appear in relevant chunks

**F. Attribute Patterns:**
- If user asks about "delivery date", extract: "delivery", "date", "delivery date", "shipped", "shipment date"
- If user asks about "amount", extract: "amount", "total", "price", "cost", "value"
- If user asks about "parties", extract: "party", "parties", company names, person names

**G. Contextual Understanding:**
- "Find all invoices for 2022" → Extract: ["invoice", "2022", "invoice number", "billing", "2022-01", "2022-12", "Jan 2022", "Dec 2022"]
  - Why? Because chunks might contain: "Invoice No: INV-2022-001", "Date: 2022-03-15", "Billing period: 2022"
- "Show me PO numbers from SE-A ELECTRONICS" → Extract: ["SE-A ELECTRONICS", "PO", "purchase order", "PO number", "PO NO", "PO#"]
  - Why? Because chunks might say "PO NO: SEA201113A" or "Purchase Order Number: SEA201113A"
- "What is the delivery date for MS16995-10B?" → Extract: ["MS16995-10B", "delivery", "delivery date", "shipped", "shipment", "FOB", "FCA", "date"]
  - Why? Because chunks might contain "Delivery Date: 2022-01-15" or "Shipped via: FEDEX" or "FOB: FCA U.S. AIRPORT"

**Critical Thinking Rules:**
1. **Think about variations**: If user says "invoice", chunks might say "Invoice", "INVOICE", "invoice number", "billing document"
2. **Think about patterns**: If user mentions "2022", chunks might have "2022", "2022-01", "01/2022", "January 2022"
3. **Think about context**: If user asks about "delivery", relevant chunks might mention "delivery date", "shipped", "shipment", "FOB", "FCA"
4. **Think about implicit concepts**: "find all invoices" implies searching for invoice-like documents, invoice numbers, billing information
5. **Preserve exact formats**: For identifiers, preserve exact case/hyphens. For concepts, include variations
6. **Prioritize specificity**: More specific terms first (e.g., "MS16995-10B" before "MS16995")

**Output Format:**
Return a JSON array of strings. Include:
- All explicit identifiers/entities (exact format)
- All document types mentioned or implied
- All temporal references (years, dates, date patterns)
- All semantic concepts and related terms that would help find relevant chunks
- Variations and patterns that might appear in chunks

**Examples:**

Query: "Show me all invoices for PO number SEA201113A from SE-A ELECTRONICS"
Output: ["SEA201113A", "SE-A ELECTRONICS", "invoice", "invoice number", "billing", "PO", "PO number", "PO NO", "purchase order"]

Query: "Find all invoices for 2022"
Output: ["invoice", "2022", "invoice number", "billing", "2022-01", "2022-12", "Jan 2022", "Dec 2022", "2022-", "payment", "amount"]

Query: "What is the delivery date for MS16995-10B and MS16995-20?"
Output: ["MS16995-10B", "MS16995-20", "delivery", "delivery date", "shipped", "shipment", "shipment date", "FOB", "FCA", "date", "MS16995"]

Query: "Show me payment terms for ASSURED Components"
Output: ["ASSURED Components", "payment", "payment terms", "NET 30", "NET", "due date", "terms", "payment due", "amount", "total"]

Query: "Find contracts with SE-A ELECTRONICS in 2023"
Output: ["SE-A ELECTRONICS", "contract", "agreement", "2023", "2023-01", "2023-12", "Jan 2023", "Dec 2023", "2023-", "party", "parties"]`;

  const userPrompt = `Analyze this query deeply and extract ALL searchable concepts, entities, identifiers, and patterns that would help locate relevant document chunks.

Think like a human: What would you look for in document text to find the answer? What variations and patterns might appear?

Query: "${userQuery}"

${querySpec?.exactIdentifiers && querySpec.exactIdentifiers.length > 0
      ? `\nAlready known identifiers (include these): ${querySpec.exactIdentifiers.join(', ')}`
      : ''}
${querySpec?.parties && querySpec.parties.length > 0
      ? `\nAlready known parties (include these): ${querySpec.parties.join(', ')}`
      : ''}
${querySpec?.date_range
      ? `\nDate range context: ${querySpec.date_range.from_date || querySpec.date_range.from_year || ''} to ${querySpec.date_range.to_date || querySpec.date_range.to_year || ''}`
      : ''}

**Think deeply:**
- What is the user's intent?
- What document types are they looking for?
- What temporal references (dates/years) are mentioned or implied?
- What entities/identifiers are explicitly mentioned?
- What RELATED terms and variations would appear in relevant chunks?
- What patterns would indicate relevance (e.g., "2022" might appear as "2022-01", "Jan 2022", etc.)?

Return ONLY a JSON array of strings. Include explicit mentions AND semantic concepts/patterns that would help find relevant chunks. No explanation, no markdown, just the array.`;

  try {
    const response = await chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], {
      temperature: 0.2, // Slightly higher for deeper semantic understanding while maintaining consistency
      maxTokens: 1000 // Increased for comprehensive extraction including variations and patterns
    });

    // Parse JSON response
    let keywords: string[] = [];
    try {
      // Extract JSON array from response (might have markdown code blocks)
      const jsonMatch = response.text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        keywords = JSON.parse(jsonMatch[0]);
        if (!Array.isArray(keywords)) {
          throw new Error('Response is not an array');
        }
        // Filter out empty strings and normalize
        keywords = keywords
          .filter(k => k && typeof k === 'string' && k.trim().length > 0)
          .map(k => k.trim());
      } else {
        throw new Error('No JSON array found in response');
      }
    } catch (parseError) {
      logger.error('❌ Failed to parse LLM keyword extraction response:', {
        error: parseError,
        response: response.text
      });
      // Fallback: use querySpec identifiers and parties if available
      keywords = [
        ...(querySpec?.exactIdentifiers || []),
        ...(querySpec?.parties || [])
      ];
    }

    // Cache the result
    keywordCache.set(cacheKey, {
      keywords,
      timestamp: new Date()
    });

    // Limit cache size (keep last 100 entries)
    if (keywordCache.size > 100) {
      const firstKey = keywordCache.keys().next().value;
      if (firstKey) {
        keywordCache.delete(firstKey);
      }
    }

    logger.info('🔍 LLM extracted keywords:', {
      query: userQuery.substring(0, 50),
      keywordCount: keywords.length,
      keywords: keywords.slice(0, 10)
    });

    return keywords;
  } catch (error: any) {
    logger.error('❌ LLM keyword extraction failed:', error);
    // Fallback: use querySpec identifiers and parties if available
    const fallbackKeywords = [
      ...(querySpec?.exactIdentifiers || []),
      ...(querySpec?.parties || [])
    ];
    logger.warn('⚠️ Using fallback keywords from querySpec:', fallbackKeywords);
    return fallbackKeywords;
  }
}

