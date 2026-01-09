/**
 * Unified Query Analysis Service
 * 
 * Combines query routing and transformation into a single LLM call
 * to reduce latency and API costs.
 * 
 * This service is opt-in via USE_UNIFIED_QUERY_ANALYSIS feature flag.
 */

import { RoutingDecision, MemoryContext } from '../types/ragTypes';
import { QuerySpec, ConversationContext } from '../types/queryTransformation';
import { formatMemoryContext } from '../utils/memoryRelevanceUtils';
import { callWithRetry } from '../utils/llmClient';
import { getDefaultModel } from '../utils/modelUtils';
import { ChatResponse } from './aiService';
import { getRelevantMemory } from './memoryService';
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
 * Unified analysis result containing both routing and transformation
 */
export interface UnifiedAnalysisResult {
  routing: RoutingDecision;
  querySpec: QuerySpec;
}

/**
 * Get unified query analysis prompt
 */
function getUnifiedAnalysisPrompt(memoryContext?: string): string {
  return `You are an intelligent query analyzer for a legal document AI assistant. Your job is to semantically understand user queries and provide both routing decisions and query transformation in a single response.

## Your Task:
Analyze the user query and provide:
1. Routing decision: Does this query need external RAG, web search, or can it use memory?
2. Query transformation: Extract structured information (intent, parties, topics, etc.)

## Routing Decision Criteria:

### Needs External RAG (document search) if:
- Query asks for NEW documents not mentioned in conversation
- Query asks for documents by topic/category not in memory
- Query asks for specific cases/parties not in previous results
- Query is a NEW search request

### Does NOT need External RAG if:
- Query is a FOLLOW-UP or REFINEMENT of previous results
- Query is asking to FILTER/SORT/ANALYZE documents already retrieved (use memory)
- Query references "these documents", "the documents above", "from the previous results" (use memory)
- Query asks for clarification or analysis of already-shown documents (use memory)
- Query is asking about documents already in conversation memory (use memory)

### Needs Web Search if:
- ⚠️ CRITICAL: Web search is DISABLED for automatic routing
- Web search will ONLY be used if explicitly requested via API parameter (searchMode='web')
- DO NOT set needsWebSearch: true in routing decisions
- All queries should route to RAG (document search) or memory instead

### Can Answer from Memory if:
- Query references previous conversation
- Query asks about documents already retrieved
- Query is a clarification or follow-up question
- Query asks to filter/analyze existing results

## Query Transformation:
Extract structured information from the query:
- Intent: SPECIFIC_CASE_LOOKUP | COUNTRY_CASES | TOPIC_SEARCH | MATTER_SUMMARY | SIMILAR_CASES | GENERAL_QA
- Parties: names of parties involved
- Case names: explicit case names mentioned
- Jurisdictions: ISO country codes (IN, KR, US, UK, etc.)
- Countries: full country names
- Topics: legal topics mentioned
- Date range: years or specific dates
- Filters: document types, languages, file extensions
- Limit: number of results requested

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
    "intent": "SPECIFIC_CASE_LOOKUP" | "COUNTRY_CASES" | "TOPIC_SEARCH" | "MATTER_SUMMARY" | "SIMILAR_CASES" | "GENERAL_QA",
    "query_text": "Original user query text (keep as-is). This query has already been preprocessed, so use it directly.",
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
  }
}

## Examples:

Query: "Can you give me documents related to logistics for a brand"
{
  "routing": {
    "needsExternalRAG": true,
    "needsWebSearch": false,
    "useMemory": false,
    "confidence": 0.95,
    "reasoning": "New search request for documents by topic",
    "memoryReferences": []
  },
  "querySpec": {
    "intent": "TOPIC_SEARCH",
    "query_text": "Can you give me documents related to logistics for a brand",
    "topics": ["logistics"],
    "confidence": 0.9,
    "limit": 30
  }
}

Query: "Can you filter out court orders from those documents"
{
  "routing": {
    "needsExternalRAG": false,
    "needsWebSearch": false,
    "useMemory": true,
    "confidence": 0.9,
    "reasoning": "Follow-up query asking to filter previously retrieved documents",
    "memoryReferences": ["doc_id_1", "doc_id_2"]
  },
  "querySpec": {
    "intent": "GENERAL_QA",
    "query_text": "Can you filter out court orders from those documents",
    "filters": {
      "doc_types": ["order"]
    },
    "confidence": 0.85,
    "limit": 30
  }
}
Note: This is a regular follow-up filtering existing results - uses memory ✅

Query: "Tell me more about the first document"
{
  "routing": {
    "needsExternalRAG": false,
    "needsWebSearch": false,
    "useMemory": true,
    "confidence": 0.95,
    "reasoning": "Regular follow-up question about already-retrieved document",
    "memoryReferences": ["doc_id_1"]
  },
  "querySpec": {
    "intent": "GENERAL_QA",
    "query_text": "Tell me more about the first document",
    "confidence": 0.9,
    "limit": 30
  }
}
Note: This is a regular follow-up clarification - uses memory ✅

Now analyze the user query semantically and provide both routing and transformation.`;
}

/**
 * Perform unified query analysis (routing + transformation)
 * 
 * @param query - User query string
 * @param sessionId - Optional session ID for memory context
 * @param conversationContext - Optional conversation context
 * @param conversationHistory - Optional conversation history
 * @param searchMode - Optional search mode ('document', 'web', or 'all')
 * @param preFetchedMemory - Optional pre-fetched memory context to avoid duplicate fetching
 * @returns Unified analysis result with routing and query spec
 */
export async function unifiedQueryAnalysis(
  query: string,
  sessionId: string | undefined,
  conversationContext?: ConversationContext,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
  searchMode?: string,
  preFetchedMemory?: MemoryContext | null
): Promise<UnifiedAnalysisResult> {
  logger.info('🔄 Starting unified query analysis:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    sessionId,
    hasContext: !!conversationContext
  });

  try {
    // Get memory context if session exists
    let memoryContextString = '';
    if (sessionId) {
      // Use pre-fetched memory if available, otherwise fetch
      let memoryContext: MemoryContext | null = null;
      
      if (preFetchedMemory) {
        memoryContext = preFetchedMemory;
        logger.debug('Using pre-fetched memory context');
      } else {
        try {
          memoryContext = await getRelevantMemory(sessionId, query);
        } catch (error) {
          logger.warn('Failed to retrieve memory context for unified analysis:', error);
        }
      }
      
      if (memoryContext) {
        if (hasValidMemory(memoryContext)) {
          memoryContextString = formatMemoryContext(memoryContext);
        }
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
    const systemPrompt = getUnifiedAnalysisPrompt(explicitMemoryStatus);
    
    // Build user prompt
    let userPrompt = `User Query: "${query}"\n\n`;
    
    // Include conversation history if available for context
    if (conversationHistory && conversationHistory.length > 0) {
      const recentHistory = conversationHistory
        .slice(-3)
        .map((msg, idx) => `${msg.type === 'user' ? 'User' : 'Assistant'}: ${msg.content}`)
        .join('\n');
      
      if (recentHistory) {
        userPrompt += `Recent Conversation History:\n${recentHistory}\n\n`;
      }
    }
    
    userPrompt += `Analyze this query and provide both routing decision and query transformation.${!memoryContextString ? '\n\n⚠️ REMINDER: No memory available - this query MUST use RAG if it asks for documents.' : ''}`;

    logger.debug('Calling LLM for unified analysis...');
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ], {
        model: getDefaultModel(),
        temperature: 0.1, // Low temperature for consistent decisions
        maxTokens: 2000 // More tokens for combined response
      }),
      'unified query analysis',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    let analysisResult: UnifiedAnalysisResult;
    try {
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        
        // Validate and build routing decision
        // CRITICAL: Web search is disabled for automatic routing - only use if explicitly requested via API
        const routing: RoutingDecision = {
          needsExternalRAG: parsed.routing?.needsExternalRAG ?? true,
          needsWebSearch: false, // Always false - web search only via explicit API parameter
          useMemory: parsed.routing?.useMemory ?? false,
          confidence: Math.max(0, Math.min(1, parsed.routing?.confidence ?? 0.7)),
          reasoning: parsed.routing?.reasoning || 'No reasoning provided',
          memoryReferences: parsed.routing?.memoryReferences || [],
          filterInstructions: parsed.routing?.filterInstructions
        };

        // ✅ FIX: Normalize field names - LLM may return queryText (camelCase) instead of query_text (snake_case)
        const normalizedQueryText = parsed.querySpec?.query_text || parsed.querySpec?.queryText || query;
        if (parsed.querySpec?.queryText && !parsed.querySpec?.query_text) {
          logger.info('✅ Normalized queryText → query_text in unified analysis response');
        }
        
        // Validate and build query spec
        // ✅ CRITICAL: Always use original query as fallback to preserve user's original query
        const querySpec: QuerySpec = {
          intent: parsed.querySpec?.intent || 'GENERAL_QA',
          query_text: normalizedQueryText, // Use normalized field, fallback to original query
          confidence: Math.max(0, Math.min(1, parsed.querySpec?.confidence ?? 0.7)),
        };
        
        // ✅ Safety check: Ensure query_text is never empty
        if (!querySpec.query_text || querySpec.query_text.trim().length === 0) {
          logger.warn('⚠️ query_text is empty in unified analysis, using original query as fallback');
          querySpec.query_text = query;
        }

        // Add optional fields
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

        // Add routing decision to query spec (map RoutingDecision to QuerySpec format)
        querySpec.routing_decision = {
          needsRAG: routing.needsExternalRAG,
          needsWeb: routing.needsWebSearch,
          useMemory: routing.useMemory,
          confidence: routing.confidence,
          reasoning: routing.reasoning
        };
        querySpec.memory_references = routing.memoryReferences;
        querySpec.filter_instructions = routing.filterInstructions;

        analysisResult = { routing, querySpec };
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (parseError) {
      logger.error('Failed to parse unified analysis response:', parseError);
      logger.error('Response text:', response.text);
      throw new Error('Failed to parse unified analysis response');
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

    // Override: Only 'web' mode can use web search. 'document' and 'all' modes must use RAG only.
    if (searchMode !== 'web') {
      if (analysisResult.routing.needsWebSearch) {
        const modeName = searchMode === 'document' ? 'document' : 'database/all';
        logger.info(`📄 ${modeName} mode override: Preventing web search, forcing RAG instead`);
        analysisResult.routing.needsWebSearch = false;
        // If web search was suggested, override to use RAG
        if (!analysisResult.routing.needsExternalRAG && !analysisResult.routing.useMemory) {
          analysisResult.routing.needsExternalRAG = true;
        }
        analysisResult.routing.reasoning = `${modeName} mode: ${analysisResult.routing.reasoning} (web search disabled, using RAG)`;
        // Update querySpec routing decision to match
        analysisResult.querySpec.routing_decision = {
          needsRAG: analysisResult.routing.needsExternalRAG,
          needsWeb: false,
          useMemory: analysisResult.routing.useMemory,
          confidence: analysisResult.routing.confidence,
          reasoning: analysisResult.routing.reasoning
        };
      } else {
        const modeName = searchMode === 'document' ? 'document' : 'database/all';
        logger.info(`📄 ${modeName} mode: Routing decision already RAG-only, no override needed`);
      }
      
      // Final safety: Always ensure web search is false for non-web modes
      analysisResult.routing.needsWebSearch = false;
      if (analysisResult.querySpec.routing_decision) {
        analysisResult.querySpec.routing_decision.needsWeb = false;
      }
    } else {
      logger.debug('Web mode: Allowing web search if routing suggests it');
    }

    logger.info('✅ Unified analysis complete:', {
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
      searchMode: searchMode || 'all'
    });

    return analysisResult;
  } catch (error) {
    logger.error('Error in unified query analysis:', error);
    throw error;
  }
}

