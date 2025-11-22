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
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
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
      if (memoryContext) {
        const docSummaries = memoryContext.documents.map(doc => 
          `- ${doc.docName} (${doc.docId}): ${doc.summary.substring(0, 200)}`
        ).join('\n');
        
        const recentQueries = memoryContext.queryHistory
          ?.slice(-5)
          .map(q => `Q: ${q.query}\nA: ${q.response.substring(0, 150)}...`)
          .join('\n\n') || '';

        memoryContextString = `Documents in memory (${memoryContext.documents.length}):
${docSummaries}

${recentQueries ? `Recent conversation:\n${recentQueries}` : ''}`;
      }
    } catch (error) {
      logger.warn('Failed to retrieve memory context:', error);
    }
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

  // Get routing decision from LLM
  try {
    const service = await getAIService();
    const systemPrompt = getQueryRouterPrompt(fullContext);
    const userPrompt = `User Query: "${query}"\n\nAnalyze this query and determine the routing decision.`;

    logger.debug('Calling LLM for routing decision...');
    const response = await service.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], {
      model: 'gpt-5-chat-latest',
      temperature: 0.1, // Low temperature for consistent decisions
    });

    // Parse JSON response
    let routingDecision: RoutingDecision;
    try {
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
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
      logger.error('Response text:', response.text);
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

    logger.info('✅ Routing decision:', {
      needsRAG: routingDecision.needsExternalRAG,
      needsWeb: routingDecision.needsWebSearch,
      useMemory: routingDecision.useMemory,
      confidence: routingDecision.confidence,
      reasoning: routingDecision.reasoning,
      memoryRefs: routingDecision.memoryReferences?.length || 0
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

