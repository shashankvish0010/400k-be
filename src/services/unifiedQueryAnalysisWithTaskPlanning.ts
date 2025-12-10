/**
 * Unified Query Analysis with Task Planning Service
 * 
 * Combines unified query analysis and task planning into a single LLM call
 * to reduce latency and API costs (from 2 calls to 1).
 * 
 * This service is opt-in via ENABLE_COMBINED_QUERY_ANALYSIS feature flag.
 */

import { RoutingDecision } from '../types/ragTypes';
import { QuerySpec, ConversationContext } from '../types/queryTransformation';
import { TaskPlan, TaskType, RetrievalStrategy } from '../types/taskPlanning';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { isCircuitOpen, recordSuccess, recordFailure } from '../utils/circuitBreaker';
import { formatMemoryContext, hasValidMemory } from '../utils/memoryRelevanceUtils';
import { callWithRetry } from '../utils/llmClient';
import { getDefaultModel } from '../utils/modelUtils';
import { ChatResponse } from './aiService';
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
 * Combined analysis result containing routing, query spec, and task plan
 */
export interface CombinedAnalysisResult {
  routing: RoutingDecision;
  querySpec: QuerySpec;
  taskPlan: TaskPlan;
}

/**
 * Get combined analysis prompt
 */
function getCombinedAnalysisPrompt(memoryContext?: string): string {
  return `You are an intelligent query analyzer for a legal document AI assistant. Your job is to analyze user queries and provide routing decisions, query transformation, AND task planning in a single response.

## Your Task:
Analyze the user query and provide:
1. Routing decision: Does this query need external RAG, web search, or can it use memory?
2. Query transformation: Extract structured information (intent, parties, topics, etc.)
3. Task planning: Classify task type and create a task plan with retrieval strategy

## Routing Decision Criteria:

### Needs External RAG (document search) if:
- Query asks for NEW documents not mentioned in conversation
- Query asks for documents by topic/category not in memory
- Query asks for specific cases/parties not in previous results
- Query is a NEW search request

### Does NOT need External RAG if:
- Query is a FOLLOW-UP or REFINEMENT of previous results
- Query asks to FILTER/SORT/ANALYZE documents already retrieved
- Query references "these documents", "the documents above", "from the previous results"
- Query asks for clarification or analysis of already-shown documents
- Query is asking about documents already in conversation memory

### Needs Web Search if:
- Query asks for general legal knowledge not in documents
- Query asks for current events, news, or external information
- Query asks for definitions or explanations of legal concepts
- Query is asking "what is X?" or "explain Y" without document context

### Can Answer from Memory if:
- Query references previous conversation
- Query asks about documents already retrieved
- Query is a clarification or follow-up question
- Query asks to filter/analyze existing results

## Query Transformation:
Extract structured information from the query:
- Intent: SPECIFIC_CASE_LOOKUP | COUNTRY_CASES | TOPIC_SEARCH | MATTER_SUMMARY | SIMILAR_CASES | GENERAL_QA | LISTING_REPORT
- Parties: names of parties involved
- Case names: explicit case names mentioned
- Jurisdictions: ISO country codes (IN, KR, US, UK, etc.)
- Countries: full country names
- Topics: legal topics mentioned
- Date range: years or specific dates
- Filters: document types, languages, file extensions
- Limit: number of results requested

## Task Planning:
Classify the task type and determine retrieval strategy:

### Task Types:
- LISTING: "all products of X", "list all invoices"
- STRUCTURED_LISTING: "locate all X and provide, for each Y, Z" - requires sequential sub-tasks
- AGGREGATION: "total billing amount", "sum of all costs"
- COMPARISON: "compare X and Y", "differences between"
- EXTRACTION: "extract invoice details", "get contract terms"
- SUMMARIZATION: "summarize case X", "brief overview"
- LOOKUP: "find invoice A123", "get document by ID"
- GENERAL_QA: General question answering
- FACT: Simple factual queries
- RELATIONSHIP: Queries about relationships between entities
- APPEARANCE_REQUIREMENT: Queries about when/how someone must appear
- FILTER_REFINEMENT: Stateful follow-up filter queries
- SORT_REFINEMENT: Stateful follow-up sort queries
- COMPLEX_FACT: Complex factual queries requiring decomposition

### Retrieval Strategies:
- simple-hybrid: For simple listing queries
- primary-multi-query: For fact/relationship queries
- ace-complex: For complex queries requiring decomposition (STRUCTURED_LISTING, COMPLEX_FACT)

${memoryContext ? `## Current Conversation Memory:
${memoryContext}

Use this memory to determine if the query can be answered from existing context.` : `## ⚠️ CRITICAL: No conversation memory available

This is a NEW query with NO previous context. You MUST:
- Set routing.useMemory: false
- Set routing.needsExternalRAG: true for any document search queries
- Only set routing.useMemory: true if the query explicitly references previous conversation (which doesn't exist)

DO NOT use memory if no memory context is provided above.`}

## Output Format:
Return a JSON object with this structure:
{
  "routing": {
    "needsExternalRAG": boolean,
    "needsWebSearch": boolean,
    "useMemory": boolean,
    "confidence": number (0-1),
    "reasoning": "brief explanation of routing decision",
    "memoryReferences": ["doc_id_1", "doc_id_2"] (if useMemory is true, list relevant doc IDs),
    "filterInstructions": "string" (optional, for follow-up queries)
  },
  "querySpec": {
    "intent": "SPECIFIC_CASE_LOOKUP" | "COUNTRY_CASES" | "TOPIC_SEARCH" | "MATTER_SUMMARY" | "SIMILAR_CASES" | "GENERAL_QA" | "LISTING_REPORT",
    "query_text": "original user text (keep as-is)",
    "parties": ["party1", "party2"] or null,
    "case_names": ["Case Name v Defendant"] or null,
    "jurisdictions": ["IN", "KR"] or null,
    "countries": ["India", "South Korea"] or null,
    "topics": ["data privacy", "wrongful termination"] or null,
    "date_range": {
      "from_year": 2010,
      "to_year": 2025,
      "from_date": "2022-03-22",
      "to_date": "2024-12-31"
    } or null,
    "filters": {
      "must_have_full_text": boolean,
      "languages": ["en", "ko"] or null,
      "doc_types": ["case_law", "order"] or null,
      "file_extensions": ["jpg", "png", "pdf"] or null
    } or null,
    "similar_to_doc_id": "DOC_123" or null,
    "limit": 30,
    "confidence": number (0-1),
    "notes": "optional explanation"
  },
  "taskPlan": {
    "taskType": "LISTING" | "STRUCTURED_LISTING" | "AGGREGATION" | "COMPARISON" | "EXTRACTION" | "SUMMARIZATION" | "LOOKUP" | "GENERAL_QA" | "FACT" | "RELATIONSHIP" | "APPEARANCE_REQUIREMENT" | "FILTER_REFINEMENT" | "SORT_REFINEMENT" | "COMPLEX_FACT",
    "retrievalStrategy": "simple-hybrid" | "primary-multi-query" | "ace-complex",
    "estimatedComplexity": "simple" | "medium" | "complex",
    "confidence": number (0-1),
    "reasoning": "brief explanation of task plan"
  }
}

Return ONLY valid JSON, no other text.`;
}

/**
 * Perform combined query analysis and task planning
 * 
 * @param query - User query
 * @param sessionId - Optional session ID for memory context
 * @param conversationContext - Optional conversation context
 * @param conversationHistory - Optional conversation history
 * @returns Combined analysis result
 */
export async function combinedAnalysisAndTaskPlanning(
  query: string,
  sessionId?: string,
  conversationContext?: ConversationContext,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
): Promise<CombinedAnalysisResult> {
  const featureName = 'combined_query_analysis';
  
  // Check circuit breaker
  if (isCircuitOpen(featureName)) {
    logger.warn('Circuit breaker open for combined query analysis, falling back to separate calls');
    throw new Error('Circuit breaker open');
  }
  
  logger.info('🔄 Starting combined query analysis and task planning:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    hasSessionId: !!sessionId,
    hasContext: !!conversationContext
  });

  try {
    // Get memory context if session exists
    let memoryContextString = '';
    if (sessionId) {
      try {
        const memoryContext = await getRelevantMemory(sessionId, query);
        if (hasValidMemory(memoryContext)) {
          memoryContextString = formatMemoryContext(memoryContext);
        }
      } catch (error) {
        logger.warn('Failed to retrieve memory context for combined analysis:', error);
      }
    }

    // Build conversation history context
    let conversationContextString = '';
    if (conversationHistory && conversationHistory.length > 0) {
      const recentHistory = conversationHistory.slice(-10);
      conversationContextString = recentHistory.map(msg => 
        `${msg.type === 'user' ? 'User' : 'Assistant'}: ${msg.content}`
      ).join('\n');
    }

    // Combine contexts
    const fullContext = memoryContextString 
      ? `${memoryContextString}\n\n${conversationContextString}`
      : conversationContextString || 'No previous context available.';

    const explicitMemoryStatus = memoryContextString || 
      '⚠️ CRITICAL: No conversation memory available - this is a NEW query. You MUST set routing.useMemory: false and routing.needsExternalRAG: true for document search queries.';

    // Get LLM service
    const service = await getAIService();
    const systemPrompt = getCombinedAnalysisPrompt(explicitMemoryStatus);
    const userPrompt = `User Query: "${query}"\n\nAnalyze this query and provide routing decision, query transformation, and task plan.${!memoryContextString ? '\n\n⚠️ REMINDER: No memory available - this query MUST use RAG if it asks for documents.' : ''}`;

    logger.debug('Calling LLM for combined analysis...');
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ], {
        model: getDefaultModel(),
        temperature: 0.1, // Low temperature for consistent decisions
        maxTokens: 3000 // More tokens for combined response
      }),
      'combined query analysis and task planning',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    let analysisResult: CombinedAnalysisResult;
    try {
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        
        // Validate and build routing decision
        const routing: RoutingDecision = {
          needsExternalRAG: parsed.routing?.needsExternalRAG ?? true,
          needsWebSearch: parsed.routing?.needsWebSearch ?? false,
          useMemory: parsed.routing?.useMemory ?? false,
          confidence: Math.max(0, Math.min(1, parsed.routing?.confidence ?? 0.7)),
          reasoning: parsed.routing?.reasoning || 'No reasoning provided',
          memoryReferences: parsed.routing?.memoryReferences || [],
          filterInstructions: parsed.routing?.filterInstructions
        };

        // Validate and build query spec
        const querySpec: QuerySpec = {
          intent: parsed.querySpec?.intent || 'GENERAL_QA',
          query_text: parsed.querySpec?.query_text || query,
          confidence: Math.max(0, Math.min(1, parsed.querySpec?.confidence ?? 0.7)),
        };

        // Add optional fields to query spec
        if (parsed.querySpec?.parties && Array.isArray(parsed.querySpec.parties)) {
          querySpec.parties = parsed.querySpec.parties;
        }
        if (parsed.querySpec?.case_names && Array.isArray(parsed.querySpec.case_names)) {
          querySpec.case_names = parsed.querySpec.case_names;
        }
        if (parsed.querySpec?.jurisdictions && Array.isArray(parsed.querySpec.jurisdictions)) {
          querySpec.jurisdictions = parsed.querySpec.jurisdictions;
        }
        if (parsed.querySpec?.countries && Array.isArray(parsed.querySpec.countries)) {
          querySpec.countries = parsed.querySpec.countries;
        }
        if (parsed.querySpec?.topics && Array.isArray(parsed.querySpec.topics)) {
          querySpec.topics = parsed.querySpec.topics;
        }
        if (parsed.querySpec?.date_range) {
          querySpec.date_range = parsed.querySpec.date_range;
        }
        if (parsed.querySpec?.filters) {
          querySpec.filters = parsed.querySpec.filters;
        }
        if (parsed.querySpec?.similar_to_doc_id) {
          querySpec.similar_to_doc_id = parsed.querySpec.similar_to_doc_id;
        }
        if (parsed.querySpec?.limit) {
          querySpec.limit = Math.min(parsed.querySpec.limit, 100);
        }
        if (parsed.querySpec?.notes) {
          querySpec.notes = parsed.querySpec.notes;
        }
        if (parsed.querySpec?.exactIdentifiers && Array.isArray(parsed.querySpec.exactIdentifiers)) {
          querySpec.exactIdentifiers = parsed.querySpec.exactIdentifiers;
        }

        // Extract doc_refs from context
        const docRefs: string[] = [];
        if (conversationContext?.attachedDocuments) {
          for (const doc of conversationContext.attachedDocuments) {
            docRefs.push(doc.docId);
          }
        }
        if (conversationContext?.activeDocuments) {
          for (const doc of conversationContext.activeDocuments) {
            if (!docRefs.includes(doc.docId)) {
              docRefs.push(doc.docId);
            }
          }
        }
        if (docRefs.length > 0) {
          querySpec.doc_refs = docRefs;
        }

        // Add routing decision to query spec
        querySpec.routing_decision = {
          needsRAG: routing.needsExternalRAG,
          needsWeb: routing.needsWebSearch,
          useMemory: routing.useMemory,
          confidence: routing.confidence,
          reasoning: routing.reasoning
        };
        querySpec.memory_references = routing.memoryReferences;
        querySpec.filter_instructions = routing.filterInstructions;

        // Build task plan
        const taskPlan: TaskPlan = {
          taskType: parsed.taskPlan?.taskType || 'GENERAL_QA',
          subTasks: [], // Sub-tasks will be generated by task planning service if needed
          requiresAggregation: parsed.taskPlan?.taskType === 'AGGREGATION',
          requiresMultiStep: parsed.taskPlan?.taskType === 'STRUCTURED_LISTING',
          estimatedComplexity: parsed.taskPlan?.estimatedComplexity || 'medium',
          confidence: Math.max(0, Math.min(1, parsed.taskPlan?.confidence ?? 0.7)),
          reasoning: parsed.taskPlan?.reasoning || 'No reasoning provided',
          retrievalStrategy: parsed.taskPlan?.retrievalStrategy || RetrievalStrategy.PRIMARY_MULTI_QUERY
        };

        // Add task type to query spec
        querySpec.taskType = taskPlan.taskType;
        querySpec.retrievalStrategy = taskPlan.retrievalStrategy;

        analysisResult = { routing, querySpec, taskPlan };
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (parseError) {
      logger.error('Failed to parse combined analysis response:', parseError);
      logger.error('Response text:', response.text);
      recordFailure(featureName);
      throw new Error('Failed to parse combined analysis response');
    }

    // Safety override: if memory is empty, force useMemory to false
    if (!memoryContextString && analysisResult.routing.useMemory) {
      logger.warn('⚠️ LLM incorrectly returned useMemory: true when memory is empty. Overriding to false.');
      analysisResult.routing.useMemory = false;
      analysisResult.routing.needsExternalRAG = true;
      analysisResult.routing.reasoning = `Memory is empty. ${analysisResult.routing.reasoning}`;
      analysisResult.routing.memoryReferences = [];
      analysisResult.querySpec.routing_decision = {
        needsRAG: analysisResult.routing.needsExternalRAG,
        needsWeb: analysisResult.routing.needsWebSearch,
        useMemory: analysisResult.routing.useMemory,
        confidence: analysisResult.routing.confidence,
        reasoning: analysisResult.routing.reasoning
      };
      analysisResult.querySpec.memory_references = [];
    }

    recordSuccess(featureName);
    
    logger.info('✅ Combined analysis complete:', {
      routing: {
        needsRAG: analysisResult.routing.needsExternalRAG,
        needsWeb: analysisResult.routing.needsWebSearch,
        useMemory: analysisResult.routing.useMemory,
        confidence: analysisResult.routing.confidence
      },
      querySpec: {
        intent: analysisResult.querySpec.intent,
        confidence: analysisResult.querySpec.confidence,
        hasParties: (analysisResult.querySpec.parties?.length || 0) > 0,
        hasTopics: (analysisResult.querySpec.topics?.length || 0) > 0
      },
      taskPlan: {
        taskType: analysisResult.taskPlan.taskType,
        retrievalStrategy: analysisResult.taskPlan.retrievalStrategy,
        complexity: analysisResult.taskPlan.estimatedComplexity,
        confidence: analysisResult.taskPlan.confidence
      }
    });

    return analysisResult;
  } catch (error) {
    recordFailure(featureName);
    logger.error('Error in combined query analysis and task planning:', error);
    throw error;
  }
}
