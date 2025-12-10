/**
 * Query Router Service
 * 
 * LLM-based decision layer that analyzes queries before RAG
 * to determine optimal processing path.
 */

import { RoutingDecision } from '../types/ragTypes';
import { MemoryContext } from '../types/ragTypes';
import { getQueryRouterPrompt } from '../prompts/queryRouterPrompts';
import { getRelevantMemory } from './memoryService';
import { shouldUseMemory } from './smartMemoryRouter';
import { hasValidMemory, formatMemoryContext } from '../utils/memoryRelevanceUtils';
import { callWithRetry } from '../utils/llmClient';
import { getDefaultModel } from '../utils/modelUtils';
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
 * Route a query to determine processing path
 */
export async function routeQuery(
  query: string,
  sessionId: string | undefined,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
  searchMode?: string
): Promise<RoutingDecision> {
  logger.info('🔀 Routing query:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    sessionId,
    hasHistory: !!conversationHistory && conversationHistory.length > 0
  });

  // Get memory context if session exists
  let memoryContext: MemoryContext | null = null;
  let memoryContextString = '';

  if (sessionId) {
    try {
      memoryContext = await getRelevantMemory(sessionId, query);
      if (hasValidMemory(memoryContext)) {
        memoryContextString = formatMemoryContext(memoryContext);
      }
    } catch (error) {
      logger.warn('Failed to retrieve memory context:', error);
    }
  }

  // Smart memory routing: check if query should use memory before LLM call
  // Use utility to check if memory is valid
  if (hasValidMemory(memoryContext)) {
    const memoryDecision = await shouldUseMemory(query, memoryContext, conversationHistory || []);
    
    // If heuristic check was confident, use it directly
    if (memoryDecision.confidence >= 0.9) {
      logger.info('✅ Smart memory routing decision (high confidence):', {
        useMemory: memoryDecision.useMemory,
        confidence: memoryDecision.confidence,
        reasoning: memoryDecision.reasoning
      });
      
      return {
        needsExternalRAG: !memoryDecision.useMemory,
        needsWebSearch: false,
        useMemory: memoryDecision.useMemory,
        confidence: memoryDecision.confidence,
        reasoning: memoryDecision.reasoning,
        memoryReferences: memoryDecision.useMemory && memoryContext 
          ? memoryContext.documents.map(d => d.docId)
          : []
      };
    }
    
    // If memory relevance is low (< 0.3), skip LLM call and go straight to RAG
    if (memoryDecision.memoryRelevance !== undefined && memoryDecision.memoryRelevance < 0.3) {
      logger.info('✅ Smart memory routing: low relevance, skipping to RAG');
      return {
        needsExternalRAG: true,
        needsWebSearch: false,
        useMemory: false,
        confidence: 1 - memoryDecision.memoryRelevance,
        reasoning: memoryDecision.reasoning,
        memoryReferences: []
      };
    }
  } else {
    // ✅ FIX: If memory is empty, log it clearly
    logger.info('ℹ️ No memory available or memory is empty - will route to RAG');
  }

  // Build conversation history context
  let conversationContext = '';
  if (conversationHistory && conversationHistory.length > 0) {
    const recentHistory = conversationHistory.slice(-10); // Last 10 messages
    conversationContext = recentHistory.map(msg => 
      `${msg.type === 'user' ? 'User' : 'Assistant'}: ${msg.content}`
    ).join('\n');
  }

  // Combine contexts
  const fullContext = memoryContextString 
    ? `${memoryContextString}\n\n${conversationContext}`
    : conversationContext || 'No previous context available.';

  const hasMemory = hasValidMemory(memoryContext);

  // ✅ FIX: If no memory, make it explicit in the prompt
  const explicitMemoryStatus = hasValidMemory(memoryContext)
    ? fullContext 
    : '⚠️ CRITICAL: No conversation memory available - this is a NEW query. You MUST set useMemory: false and needsExternalRAG: true for document search queries.';

  // Get routing decision from LLM
  try {
    const service = await getAIService();
    const systemPrompt = getQueryRouterPrompt(explicitMemoryStatus);
    const userPrompt = `User Query: "${query}"\n\nAnalyze this query and determine the routing decision.${!hasValidMemory(memoryContext) ? '\n\n⚠️ REMINDER: No memory available - this query MUST use RAG if it asks for documents.' : ''}`;

    logger.debug('Calling LLM for routing decision...');
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry(
      () => service.chat([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ], {
        model: getDefaultModel(),
        temperature: 0.1, // Low temperature for consistent decisions
      }),
      'query routing',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    let routingDecision: RoutingDecision;
    try {
      const responseText = (response as any).text || '';
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        routingDecision = {
          needsExternalRAG: parsed.needsExternalRAG ?? true, // Default to RAG if unclear
          needsWebSearch: parsed.needsWebSearch ?? false,
          useMemory: parsed.useMemory ?? false,
          confidence: Math.max(0, Math.min(1, parsed.confidence ?? 0.7)),
          reasoning: parsed.reasoning || 'No reasoning provided',
          memoryReferences: parsed.memoryReferences || [],
          filterInstructions: parsed.filterInstructions
        };
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (parseError) {
      logger.error('Failed to parse routing decision:', parseError);
      logger.error('Response text:', (response as any).text);
      // Fallback: default routing decision
      routingDecision = {
        needsExternalRAG: true,
        needsWebSearch: false,
        useMemory: false,
        confidence: 0.5,
        reasoning: 'Failed to parse LLM response, defaulting to RAG',
        memoryReferences: []
      };
    }

    // ✅ FIX: Safety override - web search is disabled for automatic routing
    if (routingDecision.needsWebSearch) {
      logger.warn('⚠️ LLM incorrectly returned needsWebSearch: true. Web search is disabled for automatic routing. Overriding to false.');
      routingDecision.needsWebSearch = false;
      routingDecision.needsExternalRAG = true; // Route to RAG instead
      routingDecision.reasoning = `Web search disabled. ${routingDecision.reasoning}`;
    }
    
    // ✅ FIX: Safety override - if memory is empty, force useMemory to false
    if (!hasValidMemory(memoryContext) && routingDecision.useMemory) {
      logger.warn('⚠️ LLM incorrectly returned useMemory: true when memory is empty. Overriding to false.');
      routingDecision.useMemory = false;
      routingDecision.needsExternalRAG = true; // Force RAG for document queries
      routingDecision.reasoning = `Memory is empty. ${routingDecision.reasoning}`;
      routingDecision.memoryReferences = [];
    }

    // Override: Only 'web' mode can use web search. 'document' and 'all' modes must use RAG only.
    if (searchMode !== 'web') {
      if (routingDecision.needsWebSearch) {
        const modeName = searchMode === 'document' ? 'document' : 'database/all';
        logger.info(`📄 ${modeName} mode override: Preventing web search, forcing RAG instead`);
        routingDecision.needsWebSearch = false;
        // If web search was suggested, override to use RAG
        if (!routingDecision.needsExternalRAG && !routingDecision.useMemory) {
          routingDecision.needsExternalRAG = true;
        }
        routingDecision.reasoning = `${modeName} mode: ${routingDecision.reasoning} (web search disabled, using RAG)`;
      } else {
        const modeName = searchMode === 'document' ? 'document' : 'database/all';
        logger.info(`📄 ${modeName} mode: Routing decision already RAG-only, no override needed`);
      }
      
      // Final safety: Always ensure web search is false for non-web modes
      routingDecision.needsWebSearch = false;
    } else {
      logger.debug('Web mode: Allowing web search if routing suggests it');
    }

    logger.info('✅ Routing decision:', {
      needsRAG: routingDecision.needsExternalRAG,
      needsWeb: routingDecision.needsWebSearch,
      useMemory: routingDecision.useMemory,
      confidence: routingDecision.confidence,
      reasoning: routingDecision.reasoning,
      memoryRefs: routingDecision.memoryReferences?.length || 0,
      hasMemory: hasMemory, // ✅ Log memory status
      searchMode: searchMode || 'all' // Log search mode
    });

    return routingDecision;
  } catch (error) {
    logger.error('Error in query routing:', error);
    // Fallback: default to RAG
    return {
      needsExternalRAG: true,
      needsWebSearch: false,
      useMemory: false,
      confidence: 0.3,
      reasoning: 'Error in routing, defaulting to RAG',
      memoryReferences: []
    };
  }
}

/**
 * Quick check if query is a follow-up (heuristic-based, faster than LLM)
 */
export function isLikelyFollowUpQuery(
  query: string,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
): boolean {
  const lowerQuery = query.toLowerCase();
  
  // Follow-up indicators
  const followUpKeywords = [
    'filter', 'sort', 'show', 'display', 'these', 'those', 'above', 'below',
    'from the', 'in the', 'of the', 'first', 'second', 'last', 'previous',
    'more about', 'tell me about', 'explain', 'what about', 'how about',
    'also', 'and', 'what else', 'another', 'other'
  ];

  const hasFollowUpKeyword = followUpKeywords.some(keyword => 
    lowerQuery.includes(keyword)
  );

  // Check if query references previous messages
  const hasReference = conversationHistory && conversationHistory.length > 0 &&
    (lowerQuery.includes('that') || lowerQuery.includes('this') || 
     lowerQuery.includes('it') || lowerQuery.includes('they'));

  return hasFollowUpKeyword || hasReference || false;
}

