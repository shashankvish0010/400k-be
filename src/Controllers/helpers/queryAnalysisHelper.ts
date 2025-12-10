/**
 * Query Analysis Helper
 * 
 * Handles query analysis with unified (Mode A) as default and separate (Mode B) as fallback
 */

import { ConversationContext } from '../../types/queryTransformation';
import { RoutingDecision } from '../../types/ragTypes';
import { QuerySpec } from '../../types/queryTransformation';
import { routeQuery } from '../../services/queryRouterService';
import { transformQuery } from '../../services/queryTransformationService';
import logger from '../../utils/logger';

/**
 * Perform unified query analysis (Mode A - default)
 * Single LLM call for both routing and transformation
 */
export async function performUnifiedAnalysis(
  message: string,
  sessionId: string | undefined,
  conversationContext: ConversationContext | undefined,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>
): Promise<{ routingDecision: RoutingDecision; querySpec: QuerySpec }> {
  try {
    const { unifiedQueryAnalysis } = await import('../../services/unifiedQueryAnalysisService');
    const unifiedResult = await unifiedQueryAnalysis(
      message,
      sessionId,
      conversationContext,
      conversationHistory
    );
    
    logger.info('✅ Used unified query analysis (single LLM call)');
    
    return {
      routingDecision: unifiedResult.routing,
      querySpec: unifiedResult.querySpec
    };
  } catch (error) {
    logger.error('Unified query analysis failed:', error);
    throw error;
  }
}

/**
 * Perform separate query analysis (Mode B - fallback)
 * Sequential LLM calls for routing then transformation
 */
export async function performSeparateAnalysis(
  message: string,
  sessionId: string | undefined,
  conversationContext: ConversationContext | undefined,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>
): Promise<{ routingDecision: RoutingDecision; querySpec: QuerySpec }> {
  logger.info('Using separate query analysis (fallback mode)');
  
  // Step 1: Query Router - Determine processing path
  const routingDecision = await routeQuery(message, sessionId, conversationHistory);
  
  logger.info('🔀 Routing decision:', {
    needsRAG: routingDecision.needsExternalRAG,
    needsWeb: routingDecision.needsWebSearch,
    useMemory: routingDecision.useMemory,
    confidence: routingDecision.confidence,
    reasoning: routingDecision.reasoning
  });

  // Step 2: Transform query using Query Transformation Layer
  const querySpec = await transformQuery(message, conversationContext);
  
  // Add routing decision to QuerySpec
  querySpec.routing_decision = {
    needsRAG: routingDecision.needsExternalRAG,
    needsWeb: routingDecision.needsWebSearch,
    useMemory: routingDecision.useMemory,
    confidence: routingDecision.confidence,
    reasoning: routingDecision.reasoning
  };
  querySpec.memory_references = routingDecision.memoryReferences || [];
  querySpec.filter_instructions = routingDecision.filterInstructions;
  
  return { routingDecision, querySpec };
}

/**
 * Main entry point for query analysis
 * Defaults to unified (Mode A), falls back to separate (Mode B) on error
 */
export async function analyzeQuery(
  message: string,
  sessionId: string | undefined,
  conversationContext: ConversationContext | undefined,
  conversationHistory: Array<{ type: 'user' | 'assistant'; content: string }>
): Promise<{ routingDecision: RoutingDecision; querySpec: QuerySpec }> {
  // Default to unified analysis (Mode A)
  try {
    return await performUnifiedAnalysis(message, sessionId, conversationContext, conversationHistory);
  } catch (error) {
    logger.warn('⚠️ Unified query analysis failed, using fallback (Mode B):', error);
    // Fallback to separate analysis (Mode B)
    return await performSeparateAnalysis(message, sessionId, conversationContext, conversationHistory);
  }
}






