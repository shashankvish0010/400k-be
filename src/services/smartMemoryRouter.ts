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
 * Check if memory indicates "no context found" from previous queries
 * This helps prevent using memory when previous queries found no relevant documents
 */
function memoryIndicatesNoContext(memoryContext: MemoryContext): boolean {
  // Check if memory has no documents
  if (!memoryContext.documents || memoryContext.documents.length === 0) {
    return true;
  }

  // Check recent query history for "no context found" indicators
  if (memoryContext.queryHistory && memoryContext.queryHistory.length > 0) {
    const recentQueries = memoryContext.queryHistory.slice(-3); // Check last 3 queries
    const noContextIndicators = [
      'no relevant documents',
      'no context found',
      'no documents found',
      'could not find',
      'not found',
      'no information',
      'no results',
      'no matching documents',
      'couldn\'t find',
      'unable to find',
      'did not find'
    ];

    for (const query of recentQueries) {
      const responseLower = query.response.toLowerCase();
      const hasNoContext = noContextIndicators.some(indicator => 
        responseLower.includes(indicator)
      );
      
      // Also check if query used RAG but found no documents
      if (hasNoContext || (query.usedRAG && (!query.documentIds || query.documentIds.length === 0))) {
        logger.info('⚠️ Memory indicates "no context found" from previous query:', {
          query: query.query,
          response: query.response.substring(0, 100),
          usedRAG: query.usedRAG,
          documentIds: query.documentIds?.length || 0
        });
        return true;
      }
    }
  }

  return false;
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

  // ✅ NEW: Check if memory indicates "no context found" from previous queries
  // If previous queries found no context, ignore memory and perform fresh RAG
  if (memoryIndicatesNoContext(memoryContext!)) {
    logger.info('⚠️ Memory indicates "no context found" - ignoring memory and performing fresh RAG');
    return {
      useMemory: false,
      confidence: 1.0,
      reasoning: 'Previous query found no context - performing fresh RAG search for this query'
    };
  }

  // ✅ NEW: Check for exact query match in memory history
  // If the exact same question was asked before, we can use memory
  if (memoryContext && memoryContext.queryHistory && memoryContext.queryHistory.length > 0) {
    const normalizedQuery = query.toLowerCase().trim();
    const exactMatch = memoryContext.queryHistory.find(q => 
      q.query.toLowerCase().trim() === normalizedQuery
    );
    
    if (exactMatch) {
      logger.info('✅ Exact query match found in memory history - using memory:', {
        query: query.substring(0, 100),
        previousResponse: exactMatch.response.substring(0, 100)
      });
      return {
        useMemory: true,
        confidence: 0.95,
        reasoning: 'Exact query match found in memory history - using previous response'
      };
    }
  }

  // ✅ NEW: Detect if query is asking for NEW information not in memory
  // This helps distinguish between "clarification" (use memory) vs "new search" (use RAG)
  if (memoryContext && detectNewInformationRequest(query, memoryContext)) {
    logger.info('⚠️ Query appears to request NEW information not in memory - performing fresh RAG:', {
      query: query.substring(0, 100),
      memoryDocs: memoryContext.documents.length
    });
    return {
      useMemory: false,
      confidence: 0.9,
      reasoning: 'Query requests new information not available in memory - performing fresh RAG'
    };
  }

  // Check for event type shift BEFORE heuristic check
  // This detects when query asks about different event type than memory
  if (memoryContext && detectEventTypeShift(query, memoryContext)) {
    logger.info('⚠️ Event type shift detected - performing fresh RAG:', {
      query: query.substring(0, 100),
      memoryDocs: memoryContext.documents.length
    });
    return {
      useMemory: false,
      confidence: 1.0,
      reasoning: 'Query asks about different event type than memory - performing fresh RAG'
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
  
  // ✅ ENHANCED: More conservative threshold for follow-up questions
  // For follow-up questions (when conversation history exists), require higher relevance
  const isFollowUp = conversationHistory && conversationHistory.length > 0;
  const threshold = isFollowUp ? 0.8 : 0.7; // Higher threshold for follow-ups
  
  if (relevance.score > threshold) {
    return {
      useMemory: true,
      confidence: relevance.score,
      reasoning: `Query is ${(relevance.score * 100).toFixed(0)}% relevant to memory context (threshold: ${(threshold * 100).toFixed(0)}%)`,
      memoryRelevance: relevance.score
    };
  }

  // New query - perform RAG
  return {
    useMemory: false,
    confidence: 1 - relevance.score,
    reasoning: `Query is not sufficiently related to memory (${(relevance.score * 100).toFixed(0)}% relevance, threshold: ${(threshold * 100).toFixed(0)}%). Performing new RAG search.`,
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
  
  // Keywords for listing documents (asking about sources/references)
  const listDocumentKeywords = [
    'list', 'show', 'which documents', 'what documents', 
    'name the documents', 'documents you used', 'sources',
    'references', 'cite', 'where did you get', 'from which',
    'list the documents', 'show the documents', 'name documents',
    'what are the documents', 'which files', 'what files',
    'list sources', 'show sources', 'what sources',
    'where did you get this', 'show me that document', 'show me the document',
    'can you show me', 'can you show', 'show me', 'where from',
    'from where', 'which document', 'what document'
  ];

  // Check if query is asking to list documents (only if there's history)
  const isListDocumentsQuery = history.length > 0 && 
    listDocumentKeywords.some(kw => lowerQuery.includes(kw));
  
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
  
  // Strong indicators for new query (but exclude "list documents" queries)
  const newQueryKeywords = [
    'find', 'search', 'get', 'show me all', 'list all',
    'new', 'another', 'different', 'other',
    'can you', 'please find', 'locate'
  ];

  // Don't treat "list documents" as new query if there's history
  const hasNewQueryKeyword = !isListDocumentsQuery && 
    newQueryKeywords.some(kw => lowerQuery.includes(kw));

  // Check if query references previous conversation
  const referencesPrevious = history.length > 0 && (
    lowerQuery.includes('that') || 
    lowerQuery.includes('this') ||
    lowerQuery.includes('it') ||
    lowerQuery.includes('they') ||
    lowerQuery.includes('them')
  );

  // Handle "list documents" queries - route to memory if there's history
  if (isListDocumentsQuery) {
    return {
      useMemory: true,
      confident: true,
      confidence: 0.95,
      reasoning: 'Query is asking to list documents from previous responses - routing to memory'
    };
  }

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
 * Detect if query is asking for NEW information not in memory
 * Distinguishes between "clarification" (use memory) vs "new search" (use RAG)
 */
function detectNewInformationRequest(query: string, memoryContext: MemoryContext): boolean {
  const queryLower = query.toLowerCase();
  
  // Keywords that indicate a NEW search request (not a clarification)
  const newSearchKeywords = [
    'what word did',
    'what did',
    'when did',
    'where did',
    'who did',
    'how did',
    'find',
    'search for',
    'look for',
    'show me',
    'get me',
    'retrieve',
    'locate'
  ];
  
  // Check if query contains new search keywords
  const hasNewSearchKeyword = newSearchKeywords.some(kw => queryLower.includes(kw));
  
  if (!hasNewSearchKeyword) {
    return false; // Not clearly a new search request
  }
  
  // Extract key entities from query (names, dates, specific terms)
  const entityPatterns = [
    /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\b/g, // Names (capitalized words)
    /\b\d{1,2}\/\d{1,2}\/\d{4}\b/g, // Dates
    /\b\d{4}\b/g, // Years
    /@[\w.]+/g, // Email addresses
    /\b[A-Z]{2,}\b/g // Acronyms
  ];
  
  const queryEntities: string[] = [];
  entityPatterns.forEach(pattern => {
    const matches = query.match(pattern);
    if (matches) {
      queryEntities.push(...matches.map(m => m.toLowerCase()));
    }
  });
  
  // Check if these entities are mentioned in memory
  const memoryText = [
    ...memoryContext.documents.map(d => `${d.summary} ${d.keyFacts.join(' ')}`),
    ...(memoryContext.queryHistory || []).map(q => `${q.query} ${q.response}`)
  ].join(' ').toLowerCase();
  
  // If query has entities that are NOT in memory, it's likely a new information request
  const entitiesNotInMemory = queryEntities.filter(entity => 
    entity.length > 2 && !memoryText.includes(entity)
  );
  
  if (entitiesNotInMemory.length > 0 && hasNewSearchKeyword) {
    logger.info('🔍 New information request detected:', {
      query: query.substring(0, 100),
      entitiesNotInMemory: entitiesNotInMemory.slice(0, 5),
      hasNewSearchKeyword
    });
    return true;
  }
  
  return false;
}

/**
 * Detect if query asks about different event type than memory
 */
function detectEventTypeShift(query: string, memoryContext: MemoryContext): boolean {
  const queryLower = query.toLowerCase();
  const memoryText = memoryContext.documents.map(d => 
    `${d.summary} ${d.keyFacts.join(' ')}`
  ).join(' ').toLowerCase();
  
  // Event type keywords
  const eventTypes = {
    examination: ['examination', 'deposition', 'discovery', 'testimony', 'examine', 'depose'],
    courtAppearance: ['subpoena', 'hearing', 'trial', 'court appearance', 'appear before', 'court date', 'summoned to court'],
    documentProduction: ['produce documents', 'deliver documents', 'document deadline', 'document production']
  };
  
  // Check if query mentions different event type than memory
  for (const [type, keywords] of Object.entries(eventTypes)) {
    const queryHasType = keywords.some(kw => queryLower.includes(kw));
    const memoryHasType = keywords.some(kw => memoryText.includes(kw));
    
    if (queryHasType && !memoryHasType) {
      logger.info('🔍 Event type shift detected:', {
        queryEventType: type,
        queryKeywords: keywords.filter(kw => queryLower.includes(kw)),
        memoryHasType: false
      });
      return true; // Query asks about event type not in memory
    }
  }
  
  // Check for date shifts (different years or months might indicate different events)
  const datePattern = /\b(january|february|march|april|may|june|july|august|september|october|november|december|\d{1,2}\/\d{1,2}\/\d{4}|\d{4})\b/gi;
  const queryDates = query.match(datePattern) || [];
  const memoryDates = memoryText.match(datePattern) || [];
  
  if (queryDates.length > 0 && memoryDates.length > 0) {
    // Extract years from dates
    const queryYears = queryDates.map(d => {
      const yearMatch = d.match(/\d{4}/);
      return yearMatch ? yearMatch[0] : null;
    }).filter(Boolean);
    
    const memoryYears = memoryDates.map(d => {
      const yearMatch = d.match(/\d{4}/);
      return yearMatch ? yearMatch[0] : null;
    }).filter(Boolean);
    
    // If query mentions a different year than memory, might be different event
    if (queryYears.length > 0 && memoryYears.length > 0) {
      const hasDifferentYear = queryYears.some(y => !memoryYears.includes(y));
      if (hasDifferentYear && (queryLower.includes('examination') || queryLower.includes('deposition') || 
          queryLower.includes('court') || queryLower.includes('appearance'))) {
        logger.info('🔍 Date shift detected with event keywords:', {
          queryYears,
          memoryYears,
          query: query.substring(0, 100)
        });
        return true;
      }
    }
  }
  
  return false;
}

/**
 * Check semantic relevance of query to memory
 * Enhanced to detect event type shifts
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

${memory.queryHistory && memory.queryHistory.length > 0 ? `Recent conversation:\n${memory.queryHistory.slice(-3).map(q => `Q: ${q.query}\nA: ${q.response.substring(0, 200)}...`).join('\n\n')}` : ''}

User Query: "${query}"

CRITICAL: Check if the query asks about a DIFFERENT TYPE OF EVENT than what's in memory:
- If memory contains "court appearance" but query asks about "examination" → useMemory: false
- If memory contains "examination" but query asks about "court appearance" → useMemory: false
- If memory contains "November 2023" but query asks about "June 2024" → useMemory: false
- If query asks about a different person, date, or event type → useMemory: false

Is this query:
1. Asking about documents already in memory? (useMemory: true)
2. Requesting NEW documents not in memory? (useMemory: false)

Respond with JSON:
{
  "useMemory": boolean,
  "confidence": number (0-1),
  "reasoning": "explanation including event type analysis",
  "eventTypeShift": boolean (true if query asks about different event type than memory)
}`;

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 300,
      temperature: 0.1
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      
      // If event type shift detected, force useMemory: false
      if (parsed.eventTypeShift === true) {
        logger.info('⚠️ LLM detected event type shift:', {
          query: query.substring(0, 100),
          reasoning: parsed.reasoning
        });
        return {
          score: 0.2, // Very low relevance
          reasoning: parsed.reasoning || 'Event type shift detected - query asks about different event than memory'
        };
      }
      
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

