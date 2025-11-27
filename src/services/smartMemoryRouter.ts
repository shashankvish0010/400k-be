/**
 * Smart Memory Router
 * 
 * Intelligently determines if a query should use memory or perform new RAG search
 * Uses heuristic checks and semantic relevance scoring
 */

import { MemoryContext } from '../types/ragTypes';
import { hasValidMemory } from '../utils/memoryRelevanceUtils';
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
 * Determine if query should use memory or perform new RAG
 */
export async function shouldUseMemory(
  query: string,
  memoryContext: MemoryContext | null,
  conversationHistory: Array<{ type: string; content: string }>
): Promise<{
  useMemory: boolean;
  confidence: number;
  reasoning: string;
  memoryRelevance?: number;
}> {
  // ✅ FIX: Check if memory is empty FIRST, before any heuristic checks
  if (!hasValidMemory(memoryContext)) {
    logger.info('ℹ️ Memory is empty - cannot use memory');
    return {
      useMemory: false,
      confidence: 1.0,
      reasoning: 'No memory context available - must perform new RAG search'
    };
  }

  // Quick heuristic check (fast, no LLM)
  const heuristicCheck = heuristicMemoryCheck(query, conversationHistory);
  if (heuristicCheck.confident) {
    logger.info('✅ Heuristic memory check result:', {
      useMemory: heuristicCheck.useMemory,
      confidence: heuristicCheck.confidence,
      reasoning: heuristicCheck.reasoning
    });
    return {
      useMemory: heuristicCheck.useMemory,
      confidence: heuristicCheck.confidence,
      reasoning: heuristicCheck.reasoning
    };
  }

  // Semantic relevance check (LLM-based)
  // At this point, memoryContext is guaranteed to be valid due to the check above
  const relevance = await checkMemoryRelevance(query, memoryContext!);
  
  // Only use memory if relevance > 0.7
  const threshold = 0.7;
  if (relevance.score > threshold) {
    return {
      useMemory: true,
      confidence: relevance.score,
      reasoning: `Query is ${(relevance.score * 100).toFixed(0)}% relevant to memory context`,
      memoryRelevance: relevance.score
    };
  }

  // New query - perform RAG
  return {
    useMemory: false,
    confidence: 1 - relevance.score,
    reasoning: `Query is not sufficiently related to memory (${(relevance.score * 100).toFixed(0)}% relevance). Performing new RAG search.`,
    memoryRelevance: relevance.score
  };
}

/**
 * Heuristic memory check (fast, no LLM)
 */
export function heuristicMemoryCheck(
  query: string,
  history: Array<{ type: string; content: string }>
): {
  useMemory: boolean;
  confident: boolean;
  confidence: number;
  reasoning: string;
} {
  const lowerQuery = query.toLowerCase();
  
  // Strong indicators for memory use
  const memoryKeywords = [
    'these documents', 'those documents', 'the documents above',
    'from the previous', 'from above', 'the first document',
    'the second document', 'that document', 'this document',
    'filter', 'sort', 'show me', 'display', 'which of',
    'tell me more about', 'explain', 'what about',
    'the documents', 'the files', 'the results'
  ];

  const hasMemoryKeyword = memoryKeywords.some(kw => lowerQuery.includes(kw));
  
  // Strong indicators for new query
  const newQueryKeywords = [
    'find', 'search', 'get', 'show me all', 'list all',
    'new', 'another', 'different', 'other',
    'can you', 'please find', 'locate'
  ];

  const hasNewQueryKeyword = newQueryKeywords.some(kw => lowerQuery.includes(kw));

  // Check if query references previous conversation
  const referencesPrevious = history.length > 0 && (
    lowerQuery.includes('that') || 
    lowerQuery.includes('this') ||
    lowerQuery.includes('it') ||
    lowerQuery.includes('they') ||
    lowerQuery.includes('them')
  );

  if (hasMemoryKeyword && !hasNewQueryKeyword) {
    return {
      useMemory: true,
      confident: true,
      confidence: 0.9,
      reasoning: 'Query contains explicit memory reference keywords'
    };
  }

  if (hasNewQueryKeyword && !hasMemoryKeyword) {
    return {
      useMemory: false,
      confident: true,
      confidence: 0.9,
      reasoning: 'Query contains new search keywords'
    };
  }

  // Not confident from heuristics - need semantic check
  return {
    useMemory: false,
    confident: false,
    confidence: 0.5,
    reasoning: 'Heuristic check inconclusive, performing semantic check'
  };
}

/**
 * Check semantic relevance of query to memory
 */
async function checkMemoryRelevance(
  query: string,
  memory: MemoryContext
): Promise<{ score: number; reasoning: string }> {
  try {
    const service = await getAIService();
    
    const memorySummary = memory.documents.map(d => 
      `- ${d.docName}: ${d.summary.substring(0, 200)}`
    ).join('\n');

    const prompt = `Analyze if the user query is asking about documents already in memory or requesting new documents.

Memory Context:
${memorySummary}

${memory.queryHistory && memory.queryHistory.length > 0 ? `Recent conversation:\n${memory.queryHistory.slice(-3).map(q => `Q: ${q.query}\nA: ${q.response.substring(0, 100)}...`).join('\n\n')}` : ''}

User Query: "${query}"

Is this query:
1. Asking about documents already in memory? (useMemory: true)
2. Requesting NEW documents not in memory? (useMemory: false)

Respond with JSON:
{
  "useMemory": boolean,
  "confidence": number (0-1),
  "reasoning": "explanation"
}`;

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 200,
      temperature: 0.1
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        score: parsed.useMemory ? parsed.confidence : (1 - parsed.confidence),
        reasoning: parsed.reasoning || 'Semantic check completed'
      };
    }
  } catch (error) {
    logger.warn('Failed to check memory relevance with LLM:', error);
  }

  // Fallback: low relevance
  return {
    score: 0.3,
    reasoning: 'Semantic check failed, defaulting to low relevance'
  };
}

/**
 * Extract memory-related keywords from query
 */
export function extractMemoryKeywords(query: string): string[] {
  const lowerQuery = query.toLowerCase();
  const keywords: string[] = [];
  
  const memoryPatterns = [
    /these?\s+(documents?|files?|results?)/gi,
    /those?\s+(documents?|files?|results?)/gi,
    /the\s+(documents?|files?|results?)\s+(above|below|shown|listed)/gi,
    /from\s+the\s+previous/gi,
    /the\s+first\s+document/gi,
    /the\s+second\s+document/gi,
    /that\s+document/gi,
    /this\s+document/gi
  ];
  
  for (const pattern of memoryPatterns) {
    const matches = query.match(pattern);
    if (matches) {
      keywords.push(...matches);
    }
  }
  
  return keywords;
}

/**
 * Extract new query keywords from query
 */
export function extractNewQueryKeywords(query: string): string[] {
  const lowerQuery = query.toLowerCase();
  const keywords: string[] = [];
  
  const newQueryPatterns = [
    /find\s+[\w\s]+/gi,
    /search\s+for\s+[\w\s]+/gi,
    /get\s+[\w\s]+/gi,
    /show\s+me\s+all\s+[\w\s]+/gi,
    /list\s+all\s+[\w\s]+/gi,
    /new\s+[\w\s]+/gi,
    /another\s+[\w\s]+/gi,
    /different\s+[\w\s]+/gi
  ];
  
  for (const pattern of newQueryPatterns) {
    const matches = query.match(pattern);
    if (matches) {
      keywords.push(...matches);
    }
  }
  
  return keywords;
}

