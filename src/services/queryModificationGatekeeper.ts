import { callWithRetry } from '../utils/llmClient';
import { getDefaultModel } from '../utils/modelUtils';
import { ChatResponse } from './aiService';
import logger from '../utils/logger';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

export interface ModificationResult {
  isModification: boolean;
  modifiedQuery: string;  // Original query if not a modification
  originalQuery?: string;  // The previous query that was modified
  modificationType?: 'REMOVE' | 'ADD' | 'CHANGE' | 'REPLACE';
  confidence: number;
  detectionConfidence?: number;  // Confidence in detection step
  applicationConfidence?: number;  // Confidence in modification application
  reasoning?: string;  // Why it was/wasn't detected as modification
}

// ✅ NEW: Track modification history to avoid chaining
const modificationHistory = new Map<string, Array<{ originalQuery: string; modifiedQuery: string; timestamp: number }>>();

/**
 * Main entry point: Preprocess query to handle modifications
 * 
 * @param userQuery - The user's current query
 * @param conversationHistory - Conversation history to find previous queries
 * @param sessionId - Optional session ID for logging
 * @returns ModificationResult with modified query or original query
 */
export async function preprocessQuery(
  userQuery: string,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>,
  sessionId?: string
): Promise<ModificationResult> {
  logger.info('🚪 Gatekeeper: Analyzing query for modifications', {
    query: userQuery.substring(0, 100),
    hasHistory: conversationHistory.length > 0,
    sessionId
  });

  // If no conversation history, cannot be a modification
  if (!conversationHistory || conversationHistory.length === 0) {
    logger.debug('🚪 Gatekeeper: No conversation history - passing through as-is');
    return {
      isModification: false,
      modifiedQuery: userQuery,
      confidence: 1.0
    };
  }

  try {
    // ✅ NEW: Check modification history to avoid chaining modifications
    if (sessionId) {
      const history = modificationHistory.get(sessionId) || [];
      // If last query was a modification, use the original query, not the modified one
      if (history.length > 0) {
        const lastMod = history[history.length - 1];
        // If user is modifying again, they might be modifying the original, not the modified
        logger.debug('🚪 Gatekeeper: Found modification history', {
          lastModified: lastMod.modifiedQuery.substring(0, 50),
          lastOriginal: lastMod.originalQuery.substring(0, 50)
        });
      }
    }

    // Step 1: Detect if it's a modification request with enhanced context
    const detectionResult = await detectQueryModificationWithConfidence(userQuery, conversationHistory);
    
    if (!detectionResult.isModification) {
      logger.debug('🚪 Gatekeeper: Not a modification - passing through as-is', {
        confidence: detectionResult.confidence,
        reasoning: detectionResult.reasoning
      });
      return {
        isModification: false,
        modifiedQuery: userQuery,
        confidence: detectionResult.confidence,
        detectionConfidence: detectionResult.confidence,
        reasoning: detectionResult.reasoning
      };
    }

    logger.info('🔄 Gatekeeper: Modification detected', {
      confidence: detectionResult.confidence,
      reasoning: detectionResult.reasoning
    });

    // Step 2: Find the previous query to modify (with modification history awareness)
    const previousQueryResult = findPreviousSearchQueryWithContext(conversationHistory, sessionId);
    if (!previousQueryResult.query) {
      logger.warn('⚠️ Gatekeeper: Modification detected but no previous search query found - passing through as-is');
      return {
        isModification: false,
        modifiedQuery: userQuery,
        confidence: Math.min(detectionResult.confidence, 0.5),
        detectionConfidence: detectionResult.confidence,
        reasoning: detectionResult.reasoning + ' (but no previous query found)'
      };
    }

    // Step 3: Apply the modification with confidence tracking
    const applicationResult = await applyModificationWithConfidence(userQuery, previousQueryResult.query);
    
    // ✅ IMPROVED: Validate modified query
    if (!validateModifiedQuery(applicationResult.modifiedQuery, previousQueryResult.query)) {
      logger.warn('⚠️ Gatekeeper: Modified query validation failed, using original query', {
        validationIssues: applicationResult.validationIssues
      });
      return {
        isModification: false,
        modifiedQuery: userQuery,
        confidence: Math.min(detectionResult.confidence * 0.5, 0.4),
        detectionConfidence: detectionResult.confidence,
        applicationConfidence: 0.2,
        reasoning: detectionResult.reasoning + ' (but validation failed)'
      };
    }
    
    // ✅ NEW: Track modification in history
    if (sessionId) {
      const history = modificationHistory.get(sessionId) || [];
      history.push({
        originalQuery: previousQueryResult.query,
        modifiedQuery: applicationResult.modifiedQuery,
        timestamp: Date.now()
      });
      // Keep only last 10 modifications per session
      if (history.length > 10) {
        history.shift();
      }
      modificationHistory.set(sessionId, history);
    }
    
    // ✅ IMPROVED: Calculate overall confidence
    const overallConfidence = Math.min(
      detectionResult.confidence * 0.5 + applicationResult.confidence * 0.5,
      0.95
    );
    
    logger.info('✅ Gatekeeper: Modification applied successfully', {
      originalQuery: previousQueryResult.query.substring(0, 100),
      modifiedQuery: applicationResult.modifiedQuery.substring(0, 100),
      modificationType: determineModificationType(userQuery),
      overallConfidence,
      detectionConfidence: detectionResult.confidence,
      applicationConfidence: applicationResult.confidence
    });

    return {
      isModification: true,
      modifiedQuery: applicationResult.modifiedQuery,
      originalQuery: previousQueryResult.query,
      modificationType: determineModificationType(userQuery),
      confidence: overallConfidence,
      detectionConfidence: detectionResult.confidence,
      applicationConfidence: applicationResult.confidence,
      reasoning: detectionResult.reasoning
    };
  } catch (error) {
    logger.error('❌ Gatekeeper: Error processing query modification, passing through as-is:', error);
    // Fail gracefully - return original query
    return {
      isModification: false,
      modifiedQuery: userQuery,
      confidence: 0.3
    };
  }
}

/**
 * ✅ NEW: Detect modification with confidence and reasoning
 */
async function detectQueryModificationWithConfidence(
  query: string,
  history: Array<{ type: string; content: string }>
): Promise<{ isModification: boolean; confidence: number; reasoning: string }> {
  // Quick keyword check first (fast path)
  const lowerQuery = query.toLowerCase();
  const strongModificationKeywords = [
    'get rid of', 'remove', 'drop', "don't require", "no longer require",
    'change', 'modify', 'update', 'edit', 'adjust',
    'without', 'excluding', 'exclude', 'omit'
  ];
  
  const weakModificationKeywords = [
    'add', 'include', 'also', 'plus'
  ];
  
  const hasStrongKeyword = strongModificationKeywords.some(kw => lowerQuery.includes(kw));
  const hasWeakKeyword = weakModificationKeywords.some(kw => lowerQuery.includes(kw));
  
  // If no keywords at all, still check with LLM for edge cases
  if (!hasStrongKeyword && !hasWeakKeyword) {
    return await semanticModificationCheckWithConfidence(query, history);
  }

  // Semantic check via LLM for better accuracy
  try {
    const service = await getAIService();
    
    // ✅ IMPROVED: Include assistant responses for better context
    const recentHistory = history.slice(-6); // Get more context including assistant responses
    const historyWithContext = recentHistory.map((msg, idx) => {
      const role = msg.type === 'user' ? 'User' : 'Assistant';
      // Truncate long assistant responses to keep prompt manageable
      const content = msg.type === 'assistant' && msg.content.length > 200
        ? msg.content.substring(0, 200) + '...'
        : msg.content;
      return `${role}: ${content}`;
    }).join('\n');
    
    const prompt = `You are a query analyzer. Determine if the user's query is asking to MODIFY a previous search query.

CRITICAL: A modification request means the user wants to CHANGE a previous search query (remove/add/change criteria), NOT ask a new question.

## Examples of MODIFICATIONS (return true):
- "get rid of the requirement of the greeting 'hello representative Ahn'"
- "remove the starting with part"
- "don't require emails to start with that anymore"
- "change the date range to 2023"
- "modify the search to exclude invoices"
- "without the greeting part"
- "excluding invoices"
- "remove that requirement"
- "change it to 2023"
- "make it july instead"
- "add also documents from 2024" (only if clearly modifying previous query)

## Examples of NOT modifications (return false):
- "tell me more about that" (asking for explanation)
- "what does that mean" (asking for clarification)
- "explain the first document" (asking for explanation)
- "show me emails from jasmine" (new search query)
- "add jasmine to the search" (if this is a NEW search, not modifying previous)
- "include invoices" (if standalone new query)
- Regular new search queries

## Key Distinctions:
1. Modification = user wants to CHANGE previous query criteria
2. New query = user wants to search for something NEW
3. Follow-up = user wants clarification/explanation about previous results

User Query: "${query}"

Conversation History (most recent first, including assistant responses for context):
${historyWithContext}

CRITICAL: 
- Check if the query references or modifies the PREVIOUS search query, not just uses similar keywords
- Use assistant responses to understand what was searched previously
- If assistant response shows search results, the user might be modifying that search

Respond with ONLY a JSON object:
{
  "isModification": boolean,
  "confidence": number (0-1),
  "reasoning": "brief explanation - why it is or isn't a modification, reference conversation context"
}`;

    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        model: getDefaultModel(),
        temperature: 0.1,
        maxTokens: 200
      }),
      'query modification detection',
      {
        maxRetries: 2,
        initialDelay: 500
      }
    );

    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      // ✅ IMPROVED: Use confidence threshold - higher for weak keywords
      const confidenceThreshold = hasStrongKeyword ? 0.7 : 0.85;
      const isMod = parsed.isModification === true && (parsed.confidence || 0) >= confidenceThreshold;
      
      logger.debug('🚪 Gatekeeper: Modification detection result', {
        isModification: isMod,
        confidence: parsed.confidence,
        threshold: confidenceThreshold,
        reasoning: parsed.reasoning
      });
      
      return {
        isModification: isMod,
        confidence: parsed.confidence || (isMod ? 0.8 : 0.2),
        reasoning: parsed.reasoning || (isMod ? 'Detected as modification' : 'Not a modification')
      };
    }
  } catch (error) {
    logger.warn('⚠️ Gatekeeper: LLM detection failed, using keyword fallback:', error);
  }

  // ✅ IMPROVED: Fallback with confidence scoring
  if (hasStrongKeyword) {
    return {
      isModification: true,
      confidence: 0.75, // Lower confidence for keyword-only detection
      reasoning: 'Detected via keyword matching (LLM check failed)'
    };
  }
  
  return {
    isModification: false,
    confidence: 0.9,
    reasoning: 'No modification keywords found and LLM check failed'
  };
}

/**
 * Legacy function for backward compatibility
 */
async function detectQueryModification(
  query: string,
  history: Array<{ type: string; content: string }>
): Promise<boolean> {
  const result = await detectQueryModificationWithConfidence(query, history);
  return result.isModification;
}

/**
 * ✅ NEW: Semantic modification check with confidence
 */
async function semanticModificationCheckWithConfidence(
  query: string,
  history: Array<{ type: string; content: string }>
): Promise<{ isModification: boolean; confidence: number; reasoning: string }> {
  // Only check if there's conversation history
  if (!history || history.length < 2) {
    return {
      isModification: false,
      confidence: 0.95,
      reasoning: 'Insufficient conversation history'
    };
  }

  try {
    const service = await getAIService();
    const prompt = `Check if this query is modifying a previous search query (even without explicit modification keywords).

User Query: "${query}"

Recent History (including assistant responses for context):
${history.slice(-4).reverse().map((msg) => {
  const role = msg.type === 'user' ? 'User' : 'Assistant';
  const content = msg.type === 'assistant' && msg.content.length > 150
    ? msg.content.substring(0, 150) + '...'
    : msg.content;
  return `${role}: ${content}`;
}).join('\n')}

Look for:
- References to previous query ("that", "it", "the previous", "last one")
- Implicit modifications ("instead", "rather than", "not X but Y")
- Context-dependent changes
- Use assistant responses to understand what was searched

Return JSON: {"isModification": boolean, "confidence": 0-1, "reasoning": "..."}`;

    const response = await callWithRetry<ChatResponse>(
      () => service.chat([{ role: 'user', content: prompt }], {
        model: getDefaultModel(),
        temperature: 0.1,
        maxTokens: 150
      }),
      'semantic modification check',
      { maxRetries: 1, initialDelay: 300 }
    );

    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const isMod = parsed.isModification === true && (parsed.confidence || 0) > 0.8;
      return {
        isModification: isMod,
        confidence: parsed.confidence || (isMod ? 0.8 : 0.2),
        reasoning: parsed.reasoning || (isMod ? 'Semantically detected as modification' : 'Not a modification')
      };
    }
  } catch (error) {
    logger.debug('Semantic check failed, skipping:', error);
  }

  return {
    isModification: false,
    confidence: 0.85,
    reasoning: 'Semantic check inconclusive'
  };
}

/**
 * Legacy function for backward compatibility
 */
async function semanticModificationCheck(
  query: string,
  history: Array<{ type: string; content: string }>,
  hasKeywords: boolean
): Promise<boolean> {
  const result = await semanticModificationCheckWithConfidence(query, history);
  return result.isModification;
}

/**
 * ✅ NEW: Find previous query with context awareness (modification history)
 */
function findPreviousSearchQueryWithContext(
  history: Array<{ type: string; content: string }>,
  sessionId?: string
): { query: string | null; confidence: number; source: 'history' | 'modification_history' } {
  // ✅ NEW: Check modification history first
  if (sessionId) {
    const modHistory = modificationHistory.get(sessionId);
    if (modHistory && modHistory.length > 0) {
      // Use the original query from the last modification, not the modified one
      const lastMod = modHistory[modHistory.length - 1];
      logger.debug('🚪 Gatekeeper: Using original query from modification history', {
        original: lastMod.originalQuery.substring(0, 100)
      });
      return {
        query: lastMod.originalQuery,
        confidence: 0.95,
        source: 'modification_history'
      };
    }
  }
  
  // Fallback to regular history search
  const query = findPreviousSearchQuery(history);
  return {
    query,
    confidence: query ? 0.85 : 0,
    source: 'history'
  };
}

/**
 * Find the most recent search query from conversation history
 */
function findPreviousSearchQuery(
  history: Array<{ type: string; content: string }>
): string | null {
  // ✅ IMPROVED: Look backwards through history for user queries
  // Skip follow-up questions and modification requests
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.type === 'user') {
      const query = msg.content.trim();
      const lowerQuery = query.toLowerCase();
      
      // ✅ IMPROVED: More comprehensive follow-up detection
      const followUpIndicators = [
        'what', 'how', 'why', 'when', 'where',
        'tell me', 'explain', 'show me', 'give me',
        'what about', 'how about', 'what does', 'what is',
        'can you explain', 'can you tell', 'i want to know'
      ];
      
      // ✅ IMPROVED: Check if query starts with follow-up (not just contains)
      const startsWithFollowUp = followUpIndicators.some(indicator => 
        lowerQuery.startsWith(indicator)
      );
      
      // ✅ IMPROVED: Check if it's a modification request (skip it, look for original)
      const isModificationRequest = [
        'get rid of', 'remove', 'drop', "don't require",
        'change', 'modify', 'update', 'without', 'excluding'
      ].some(kw => lowerQuery.includes(kw));
      
      // ✅ IMPROVED: Check if it's too short (likely not a search query)
      const isTooShort = query.length < 10;
      
      // ✅ IMPROVED: Check if it looks like a search query (has search-like patterns)
      const hasSearchPatterns = /(from|to|dated|between|containing|about|related to|regarding)/i.test(query);
      
      // Skip if it's a follow-up, modification request, or too short
      if (startsWithFollowUp || isModificationRequest || isTooShort) {
        continue;
      }
      
      // ✅ IMPROVED: Prefer queries with search patterns, but accept any reasonable query
      if (hasSearchPatterns || query.length > 15) {
        logger.debug('🚪 Gatekeeper: Found previous search query', {
          query: query.substring(0, 100),
          position: i,
          hasSearchPatterns
        });
        return query;
      }
    }
  }

  // ✅ IMPROVED: Fallback - return most recent user query that's not a modification
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].type === 'user') {
      const query = history[i].content.trim();
      const lowerQuery = query.toLowerCase();
      
      // Skip modification requests in fallback too
      const isModificationRequest = [
        'get rid of', 'remove', 'drop', "don't require",
        'change', 'modify', 'update'
      ].some(kw => lowerQuery.includes(kw));
      
      if (!isModificationRequest && query.length > 8) {
        logger.debug('🚪 Gatekeeper: Using most recent user query as fallback', {
          query: query.substring(0, 100)
        });
        return query;
      }
    }
  }

  return null;
}

/**
 * ✅ NEW: Apply modification with confidence tracking
 */
async function applyModificationWithConfidence(
  modificationRequest: string,
  originalQuery: string
): Promise<{ modifiedQuery: string; confidence: number; validationIssues?: string[] }> {
  const result = await applyModification(modificationRequest, originalQuery);
  const validationIssues: string[] = [];
  
  // Calculate confidence based on validation
  let confidence = 0.9;
  if (!validateModifiedQuery(result, originalQuery)) {
    confidence = 0.5;
    validationIssues.push('Validation failed');
  }
  
  // Check if modified query is too similar to original (might be error)
  const similarity = calculateQuerySimilarity(result, originalQuery);
  if (similarity > 0.95) {
    confidence *= 0.7;
    validationIssues.push('Modified query too similar to original');
  }
  
  return {
    modifiedQuery: result,
    confidence,
    validationIssues: validationIssues.length > 0 ? validationIssues : undefined
  };
}

/**
 * Apply modification to previous query using semantic understanding
 */
async function applyModification(
  modificationRequest: string,
  originalQuery: string
): Promise<string> {
  try {
    const service = await getAIService();
    const prompt = `You are a query modifier. Your job is to take a previous search query and apply a modification request to it.

CRITICAL INSTRUCTIONS:
1. Understand semantically what the user wants to remove/change/add (even if they use "that", "it", "the previous")
2. Apply ONLY that change to the original query
3. Keep everything else exactly as it was
4. Return a clean, simple search query - nothing fancy, no explanations
5. Do NOT add analysis or interpretation - just the modified query
6. If the request is ambiguous, make the most reasonable interpretation based on the original query

Original Query: "${originalQuery}"

Modification Request: "${modificationRequest}"

Examples:
- Original: "emails from X to Y starting with 'hello'"
- Request: "remove the starting with part" OR "remove that part" OR "without that"
- Modified: "emails from X to Y"

- Original: "any emails dated wednesday, july 8th from jasmine legrant to unioneyj starting with 'hello representative Ahn'"
- Request: "get rid of the requirement of the greeting 'hello representative Ahn'" OR "remove that greeting requirement"
- Modified: "any emails dated wednesday, july 8th from jasmine legrant to unioneyj"

- Original: "emails from jasmine to john dated 2023"
- Request: "change it to 2024" OR "make it 2024 instead"
- Modified: "emails from jasmine to john dated 2024"

- Original: "documents about contracts"
- Request: "add also invoices" (only if clearly modifying, not new search)
- Modified: "documents about contracts and invoices"

CRITICAL: 
- If request says "remove that" or "change it", understand what "that"/"it" refers to from the original query
- Match phrases, dates, parties, or criteria mentioned in original query
- Return ONLY the modified query text, nothing else. No explanations, no JSON, just the clean modified query.`;

    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        model: getDefaultModel(),
        temperature: 0.1,
        maxTokens: 300
      }),
      'query modification application',
      {
        maxRetries: 2,
        initialDelay: 500
      }
    );

    // Extract the modified query (remove any markdown, JSON, or explanations)
    let modifiedQuery = response.text.trim();
    
    // Remove markdown code blocks if present
    modifiedQuery = modifiedQuery.replace(/^```[\w]*\n?/g, '').replace(/\n?```$/g, '');
    
    // Remove JSON wrapper if present
    const jsonMatch = modifiedQuery.match(/"modifiedQuery"\s*:\s*"([^"]+)"/);
    if (jsonMatch) {
      modifiedQuery = jsonMatch[1];
    }
    
    // Remove quotes if wrapped
    modifiedQuery = modifiedQuery.replace(/^["']|["']$/g, '');
    
    modifiedQuery = modifiedQuery.trim();

    if (!modifiedQuery || modifiedQuery.length < 5) {
      logger.warn('⚠️ Gatekeeper: Modified query too short, using original');
      return originalQuery;
    }

    return modifiedQuery;
  } catch (error) {
    logger.error('❌ Gatekeeper: Error applying modification, returning original query:', error);
    return originalQuery;
  }
}

/**
 * Validate that modified query is reasonable
 */
function validateModifiedQuery(modifiedQuery: string, originalQuery: string): boolean {
  // ✅ IMPROVED: Basic validation checks
  if (!modifiedQuery || modifiedQuery.trim().length < 5) {
    return false;
  }
  
  // Modified query should not be identical to original (unless it's a very specific case)
  if (modifiedQuery.trim().toLowerCase() === originalQuery.trim().toLowerCase()) {
    return false;
  }
  
  // Modified query should not be longer than 3x original (likely error)
  if (modifiedQuery.length > originalQuery.length * 3) {
    return false;
  }
  
  // Modified query should not be empty or just whitespace
  if (modifiedQuery.trim().length === 0) {
    return false;
  }
  
  return true;
}

/**
 * ✅ NEW: Calculate similarity between queries (0-1, where 1 = identical)
 */
function calculateQuerySimilarity(query1: string, query2: string): number {
  const words1 = query1.toLowerCase().split(/\s+/);
  const words2 = query2.toLowerCase().split(/\s+/);
  
  const set1 = new Set(words1);
  const set2 = new Set(words2);
  
  const intersection = new Set([...set1].filter(x => set2.has(x)));
  const union = new Set([...set1, ...set2]);
  
  return intersection.size / union.size;
}

/**
 * ✅ NEW: Clear modification history for a session (useful for testing/cleanup)
 */
export function clearModificationHistory(sessionId: string): void {
  modificationHistory.delete(sessionId);
  logger.debug('🧹 Cleared modification history', { sessionId });
}

/**
 * Determine modification type from user query
 */
function determineModificationType(query: string): 'REMOVE' | 'ADD' | 'CHANGE' | 'REPLACE' {
  const lowerQuery = query.toLowerCase();
  
  if (lowerQuery.includes('remove') || lowerQuery.includes('get rid of') || 
      lowerQuery.includes('drop') || lowerQuery.includes("don't require") ||
      lowerQuery.includes('without') || lowerQuery.includes('excluding')) {
    return 'REMOVE';
  }
  
  if (lowerQuery.includes('add') || lowerQuery.includes('include') || 
      lowerQuery.includes('also') || lowerQuery.includes('plus')) {
    return 'ADD';
  }
  
  if (lowerQuery.includes('change') || lowerQuery.includes('modify') || 
      lowerQuery.includes('update') || lowerQuery.includes('edit')) {
    return 'CHANGE';
  }
  
  return 'REPLACE';
}
