/**
 * Intelligent Response Router Service
 * 
 * LLM-based semantic routing that determines the optimal workflow for response generation.
 * Replaces hardcoded keyword matching with intelligent semantic understanding.
 */

import { QuerySpec } from '../types/queryTransformation';
import { CleanRAGContext } from './retrievalService';
import { TemporalQuery } from './temporalReasoningService';
import logger from '../utils/logger';
import aiService from './aiService';
import { getDefaultModel } from '../utils/modelUtils';

export interface RoutingDecision {
  workflow: 'TEMPORAL' | 'STRUCTURED_EXTRACTION' | 'MASTER_SLAVE' | 'DIRECT';
  confidence: number;
  reasoning: string;
  metadata?: {
    temporalQuery?: TemporalQuery;
    needsStructuredFields?: string[];
    complexityScore?: number;
    forcedBySize?: boolean;
  };
}

/**
 * Route query to optimal response workflow using LLM-based semantic analysis
 * Includes comprehensive edge case handling
 */
export async function routeToResponseWorkflow(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec
): Promise<RoutingDecision> {
  // ✅ FORCE MASTER_SLAVE if environment variable is set
  const FORCE_MASTER_SLAVE = process.env.FORCE_MASTER_SLAVE === 'true';
  if (FORCE_MASTER_SLAVE) {
    logger.info('🎯 FORCE_MASTER_SLAVE=true: Overriding routing decision to MASTER_SLAVE', {
      query: userQuery.substring(0, 100),
      chunkCount: ragContext.chunks.length,
      documentCount: ragContext.documents.length,
      intent: querySpec.intent,
      taskType: querySpec.taskType
    });
    return {
      workflow: 'MASTER_SLAVE',
      confidence: 1.0,
      reasoning: 'FORCE_MASTER_SLAVE environment variable is set to true - forcing MASTER_SLAVE workflow (will use Gemini via FORCE_GEMINI_FOR_MASTERSLAVE)',
      metadata: { complexityScore: 1.0 }
    };
  }

  logger.info('🧠 Intelligent routing: Analyzing query semantics for workflow selection', {
    query: userQuery.substring(0, 100),
    chunkCount: ragContext.chunks.length,
    documentCount: ragContext.documents.length,
    intent: querySpec.intent,
    taskType: querySpec.taskType
  });

  // Edge case: Very small context - prefer DIRECT workflow
  if (ragContext.chunks.length < 10) {
    logger.info('📝 Edge case: Very small context, preferring DIRECT workflow');
    return {
      workflow: 'DIRECT',
      confidence: 0.8,
      reasoning: 'Context is very small (<10 chunks), using direct response generation for efficiency.',
      metadata: { complexityScore: 0.2 }
    };
  }

  // ✅ HARD OVERRIDE: Force MASTER_SLAVE for large contexts that exceed DIRECT workflow limits
  // DIRECT workflow cannot handle contexts >500 chunks or >500k tokens due to Gemini token limits
  // Reduced from 800/700k to 500/500k for safety: token estimation can be 98% inaccurate (actual = 1.98x estimated)
  // This prevents "token count exceeds maximum" errors by routing to MASTER_SLAVE which distributes chunks
  const chunkCount = ragContext.chunks.length;
  const estimatedTokens = ragContext.metadata?.estimatedTokens || 0;
  const MAX_CHUNKS_FOR_DIRECT = 500;  // Safer limit: 500 chunks ≈ 360k tokens estimated, ~710k actual (safe for 1M limit)
  const MAX_TOKENS_FOR_DIRECT = 500000; // Safer limit: 500k tokens estimated, ~990k actual (leaves ~50k buffer for overhead)
  
  const exceedsChunkLimit = chunkCount > MAX_CHUNKS_FOR_DIRECT;
  const exceedsTokenLimit = estimatedTokens > MAX_TOKENS_FOR_DIRECT;
  
  if (exceedsChunkLimit || exceedsTokenLimit) {
    const reason = exceedsChunkLimit && exceedsTokenLimit
      ? `Context too large for DIRECT workflow: ${chunkCount} chunks (limit: ${MAX_CHUNKS_FOR_DIRECT}) and ${estimatedTokens} tokens (limit: ${MAX_TOKENS_FOR_DIRECT})`
      : exceedsChunkLimit
      ? `Context too large for DIRECT workflow: ${chunkCount} chunks exceeds limit of ${MAX_CHUNKS_FOR_DIRECT}`
      : `Context too large for DIRECT workflow: ${estimatedTokens} tokens exceeds limit of ${MAX_TOKENS_FOR_DIRECT}`;
    
    logger.info('🎯 HARD OVERRIDE: Large context detected - forcing MASTER_SLAVE to prevent token limit errors', {
      chunkCount,
      estimatedTokens,
      maxChunksForDirect: MAX_CHUNKS_FOR_DIRECT,
      maxTokensForDirect: MAX_TOKENS_FOR_DIRECT,
      exceedsChunkLimit,
      exceedsTokenLimit,
      reason
    });
    
    return {
      workflow: 'MASTER_SLAVE',
      confidence: 0.95,
      reasoning: `${reason}. MASTER_SLAVE workflow distributes chunks across multiple slave agents to stay within token limits.`,
      metadata: {
        complexityScore: 0.85,
        forcedBySize: true
      }
    };
  }

  // Edge case: Very large context - consider MASTER_SLAVE even if not explicitly complex
  if (ragContext.chunks.length > 1000) {
    logger.info('🎯 Edge case: Very large context detected, will consider MASTER_SLAVE');
    // Still use LLM to decide, but inform it of the large context
  }

  // HARD OVERRIDE: Force MASTER_SLAVE for complex structured queries (even on medium contexts)
  // This ensures comprehensive aggregation for queries asking for "all/every" with multiple fields
  const queryLower = userQuery.toLowerCase();
  // chunkCount already defined above in large context check
  const hasAllEvery = /\b(all|every|each)\b/.test(queryLower);
  const hasMultipleFields = (
    /\b(part number|quantity|manufacturer|amount|price|invoice|purchase order)\b/i.test(userQuery) &&
    (queryLower.match(/\b(and|,|also|plus)\b/g) || []).length >= 2
  );
  const requiresCrossReference = /\b(invoice|purchase order|packing list|shipping)\b/i.test(userQuery) &&
    /\b(associated|related|reference|linked)\b/i.test(userQuery);
  const isExhaustive = (querySpec as any).requiresExhaustive === true || (querySpec as any).requiresExhaustiveRetrieval === true;
  
  const isComplexStructuredQuery = (
    hasAllEvery && 
    (hasMultipleFields || requiresCrossReference) &&
    (chunkCount >= 10 || isExhaustive)
  );

  if (isComplexStructuredQuery) {
    logger.info('🎯 HARD OVERRIDE: Complex structured query with large context detected - forcing MASTER_SLAVE', {
      hasAllEvery,
      hasMultipleFields,
      requiresCrossReference,
      chunkCount,
      isExhaustive
    });
    return {
      workflow: 'MASTER_SLAVE',
      confidence: 0.95,
      reasoning: `Query asks for comprehensive extraction ("all/every") with multiple fields (${hasMultipleFields ? 'multiple fields detected' : ''}${requiresCrossReference ? ', cross-referencing required' : ''}) and context size ${chunkCount} (exhaustive=${isExhaustive}). MASTER_SLAVE is required for comprehensive aggregation and cross-referencing across documents.`,
      metadata: {
        complexityScore: 0.9,
        needsStructuredFields: ['part_number', 'quantity', 'manufacturer', 'amount']
      }
    };
  }

  try {
    // Build routing prompt with comprehensive context
    const prompt = buildRoutingPrompt(userQuery, ragContext, querySpec);

    // Call LLM for semantic routing decision with retry logic
    let response;
    let lastError: Error | null = null;
    const maxRetries = 3;
    
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        response = await aiService.chat([
          { role: 'user', content: prompt }
        ], {
          model: getDefaultModel(),
          temperature: 0.1, // Low temperature for consistent routing decisions
          maxTokens: 1000
        });
        break; // Success, exit retry loop
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt < maxRetries - 1) {
          const delay = Math.pow(2, attempt) * 1000; // Exponential backoff
          logger.warn(`⚠️ LLM routing call failed (attempt ${attempt + 1}/${maxRetries}), retrying in ${delay}ms:`, lastError.message);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    if (!response) {
      throw lastError || new Error('LLM routing call failed after retries');
    }

    // Parse LLM response
    const routingDecision = parseRoutingResponse(response.text, userQuery, querySpec);

    // Edge case: Low confidence - use conservative fallback
    if (routingDecision.confidence < 0.4) {
      logger.warn('⚠️ Low confidence routing decision, using conservative DIRECT workflow:', {
        originalWorkflow: routingDecision.workflow,
        confidence: routingDecision.confidence
      });
      return {
        workflow: 'DIRECT',
        confidence: 0.5,
        reasoning: `Low confidence in routing decision (${routingDecision.confidence.toFixed(2)}). Using conservative DIRECT workflow. Original reasoning: ${routingDecision.reasoning}`,
        metadata: routingDecision.metadata
      };
    }

    // Validate routing decision
    const validation = validateRoutingDecision(routingDecision, ragContext, querySpec);
    if (!validation.valid) {
      logger.warn('⚠️ Routing decision validation failed, using fallback:', {
        issues: validation.issues,
        originalWorkflow: routingDecision.workflow
      });
      return {
        workflow: 'DIRECT',
        confidence: 0.5,
        reasoning: `Validation failed: ${validation.issues.join(', ')}. Using conservative DIRECT workflow.`,
        metadata: routingDecision.metadata
      };
    }

    logger.info('✅ Intelligent routing decision (validated):', {
      workflow: routingDecision.workflow,
      confidence: routingDecision.confidence,
      reasoning: routingDecision.reasoning.substring(0, 200),
      metadata: routingDecision.metadata
    });

    return routingDecision;
  } catch (error) {
    logger.error('❌ Intelligent routing failed, using conservative fallback:', error);
    
    // Graceful fallback: Use DIRECT workflow with low confidence
    // This handles: LLM failures, network issues, parsing errors, etc.
    return {
      workflow: 'DIRECT',
      confidence: 0.3,
      reasoning: `Routing failed: ${error instanceof Error ? error.message : 'Unknown error'}. Using conservative DIRECT workflow.`,
      metadata: {}
    };
  }
}

/**
 * Build comprehensive routing prompt for LLM
 */
function buildRoutingPrompt(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec
): string {
  const chunkCount = ragContext.chunks.length;
  const documentCount = ragContext.documents.length;
  const estimatedTokens = ragContext.metadata.estimatedTokens || 0;

  // Extract query characteristics
  const hasExactIdentifiers = (querySpec.exactIdentifiers?.length || 0) > 0;
  const hasParties = (querySpec.parties?.length || 0) > 0;
  const hasDateRange = !!querySpec.date_range;
  const taskType = querySpec.taskType || 'UNKNOWN';
  const intent = querySpec.intent || 'GENERAL_QA';

  return `You are an expert query routing system for a legal document AI assistant. Your job is to analyze the user's query semantically and determine the optimal response generation workflow.

## User Query:
"${userQuery}"

## Query Context:
- Intent: ${intent}
- Task Type: ${taskType}
- Has Exact Identifiers (PO numbers, invoice numbers, etc.): ${hasExactIdentifiers ? 'Yes - ' + querySpec.exactIdentifiers?.join(', ') : 'No'}
- Has Parties: ${hasParties ? 'Yes - ' + querySpec.parties?.join(', ') : 'No'}
- Has Date Range: ${hasDateRange ? 'Yes' : 'No'}
- Retrieved Chunks: ${chunkCount}
- Retrieved Documents: ${documentCount}
- Estimated Tokens: ${estimatedTokens}

## Available Workflows:

### 1. TEMPORAL
Use when the query requires understanding of:
- Event sequences ("after X happened, what did Y do?")
- Chronological relationships ("what happened before X?")
- Time-based reasoning ("when did X happen?")
- Temporal cause-and-effect ("what was the sequence of events?")

**IMPORTANT**: Do NOT use TEMPORAL for:
- "Purchase order" (this is a document type, not temporal)
- "Order of events" when referring to document ordering
- Simple date queries without event sequences

### 2. STRUCTURED_EXTRACTION
Use when the query requires:
- Extracting specific structured fields (PO numbers, invoice numbers, quantities, prices, etc.)
- Listing data in a structured format ("for each occurrence", "provide all", "list all")
- Tabular or enumerated output with multiple fields per item
- **BUT ONLY if context is small/medium (<50 chunks) AND query is simple (no complex cross-referencing)**

**IMPORTANT**: 
- Works across languages - detect intent semantically, not by keywords
- **For complex structured queries (large context, "all/every", multiple fields, cross-referencing) → Use MASTER_SLAVE instead**

### 3. MASTER_SLAVE
Use when:
- Context is large (${chunkCount >= 50 ? 'YES - ' + chunkCount + ' chunks' : 'NO - ' + chunkCount + ' chunks'}) AND query requires comprehensive extraction
- Query asks for "all" or "every" with multiple fields (part numbers, quantities, manufacturers, amounts)
- Query requires cross-referencing across documents (invoices + packing lists + shipping docs)
- Query is complex and requires iterative refinement
- Multiple perspectives or deep analysis needed
- Query requires exhaustive exploration and comprehensive aggregation
- **CRITICAL**: For structured queries with large context that need comprehensive extraction → Use MASTER_SLAVE (better aggregation than STRUCTURED_EXTRACTION)

### 4. DIRECT
Use when:
- Query is straightforward and can be answered directly from context
- Context is manageable (${chunkCount < 50 ? 'YES' : 'NO'})
- No special processing needed (not temporal, not structured extraction, not complex enough for master-slave)

## Decision Criteria (FOLLOW IN ORDER):

1. **Temporal Reasoning**: Does the query ask about "what happened after/before/when" with event sequences?
   - YES → TEMPORAL
   - NO → Continue
   - **IMPORTANT**: "Purchase order" is NOT temporal - it's a document type

2. **Complexity & Context Size** (CHECK THIS BEFORE STRUCTURED_EXTRACTION):
   - Does the query ask for "all", "every", or "each"?
   - AND does it require multiple fields (part numbers, quantities, manufacturers, amounts, prices)?
   - AND does it require cross-referencing (invoices + packing lists, documents + related records)?
   - AND is context large (${chunkCount >= 50 ? 'YES - ' + chunkCount + ' chunks' : 'NO - ' + chunkCount + ' chunks'})?
   - **IF ALL ABOVE ARE TRUE → MASTER_SLAVE** (DO NOT use STRUCTURED_EXTRACTION - MASTER_SLAVE is better for comprehensive aggregation)
   - **IF context >= 50 chunks AND query asks for comprehensive extraction → MASTER_SLAVE**
   - **IF query requires cross-referencing across documents → MASTER_SLAVE**
   - NO → Continue to step 3

3. **Structured Data Extraction** (ONLY if step 2 did NOT trigger MASTER_SLAVE):
   - Does the query ask for specific fields (numbers, dates, amounts) to be extracted and listed?
   - **ONLY use STRUCTURED_EXTRACTION if:**
     * Context is small (< 50 chunks)
     * Query is simple (single field or simple list, no cross-referencing)
     * Query does NOT ask for "all/every" comprehensively
   - **DO NOT use STRUCTURED_EXTRACTION if query asks for "all/every" with multiple fields - use MASTER_SLAVE instead**
   - YES (and simple) → STRUCTURED_EXTRACTION
   - NO → Continue

4. **Default**: Use DIRECT for straightforward queries

## EXAMPLES:

**Query**: "Locate all invoices issued to SE-A ELECTRONICS that reference purchase order SEA201113A, and identify every part number, quantity shipped, manufacturer, and the total invoiced amount"
- Has "all" and "every" → YES
- Multiple fields (part numbers, quantities, manufacturers, amounts) → YES
- Cross-referencing (invoices + PO) → YES
- Context >= 50 chunks → Check context
- **DECISION: MASTER_SLAVE** (comprehensive extraction required)

**Query**: "What is the invoice number for PO SEA201113A?"
- Single field (invoice number) → Simple
- No "all/every" → Simple
- **DECISION: STRUCTURED_EXTRACTION** (if context < 50) or DIRECT (if very small)

## Edge Cases to Consider:

- **Multilingual Queries**: Understand intent in Korean, English, or other languages
- **Ambiguous Queries**: If uncertain, prefer simpler workflows (DIRECT over MASTER_SLAVE)
- **Query Translation**: Preserve identifiers (PO numbers, emails) during analysis
- **Context Size Extremes**: 
  - Very small (<10 chunks) → Prefer DIRECT
  - Very large (>1000 chunks) → Consider MASTER_SLAVE

## Your Task:

Analyze the query semantically (not by keywords) and return a JSON response:

{
  "workflow": "TEMPORAL" | "STRUCTURED_EXTRACTION" | "MASTER_SLAVE" | "DIRECT",
  "confidence": 0.0-1.0,
  "reasoning": "Clear explanation of why this workflow was chosen",
  "metadata": {
    "temporalQuery": {
      "type": "after" | "before" | "when" | "sequence" | null,
      "anchorEvent": "description of anchor event if temporal",
      "targetEntity": "entity if applicable"
    } | null,
    "needsStructuredFields": ["field1", "field2"] | null,
    "complexityScore": 0.0-1.0
  }
}

**CRITICAL**: 
- Understand semantics, not keywords
- "Purchase order" is NOT temporal - it's a document type
- Structured extraction works across languages - detect intent, not keywords
- Be conservative with confidence scores - if uncertain, use lower confidence`;
}

/**
 * Parse LLM routing response
 */
function parseRoutingResponse(
  responseText: string,
  userQuery: string,
  querySpec: QuerySpec
): RoutingDecision {
  try {
    // Extract JSON from response
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('No JSON found in LLM response');
    }

    const parsed = JSON.parse(jsonMatch[0]);

    // Validate workflow
    const validWorkflows = ['TEMPORAL', 'STRUCTURED_EXTRACTION', 'MASTER_SLAVE', 'DIRECT'];
    const workflow = validWorkflows.includes(parsed.workflow) 
      ? parsed.workflow 
      : 'DIRECT'; // Fallback to DIRECT if invalid

    // Validate confidence
    const confidence = Math.max(0, Math.min(1, parsed.confidence ?? 0.5));

    // Build metadata
    const metadata: RoutingDecision['metadata'] = {};
    
    if (parsed.metadata?.temporalQuery) {
      metadata.temporalQuery = {
        type: parsed.metadata.temporalQuery.type || 'unknown',
        anchorEvent: parsed.metadata.temporalQuery.anchorEvent || '',
        targetEntity: parsed.metadata.temporalQuery.targetEntity,
        question: userQuery,
        entities: querySpec.parties
      };
    }

    if (parsed.metadata?.needsStructuredFields) {
      metadata.needsStructuredFields = parsed.metadata.needsStructuredFields;
    }

    if (parsed.metadata?.complexityScore !== undefined) {
      metadata.complexityScore = Math.max(0, Math.min(1, parsed.metadata.complexityScore));
    }

    return {
      workflow: workflow as RoutingDecision['workflow'],
      confidence,
      reasoning: parsed.reasoning || 'No reasoning provided',
      metadata
    };
  } catch (error) {
    logger.error('Failed to parse routing response:', error);
    logger.error('Response text:', responseText);
    
    // Fallback decision
    return {
      workflow: 'DIRECT',
      confidence: 0.3,
      reasoning: `Failed to parse routing response: ${error instanceof Error ? error.message : 'Unknown error'}. Using conservative DIRECT workflow.`,
      metadata: {}
    };
  }
}

/**
 * Validate routing decision for consistency and correctness
 */
function validateRoutingDecision(
  decision: RoutingDecision,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec
): { valid: boolean; issues: string[] } {
  const issues: string[] = [];

  // Validate workflow type
  const validWorkflows = ['TEMPORAL', 'STRUCTURED_EXTRACTION', 'MASTER_SLAVE', 'DIRECT'];
  if (!validWorkflows.includes(decision.workflow)) {
    issues.push(`Invalid workflow: ${decision.workflow}`);
  }

  // Validate confidence score
  if (decision.confidence < 0 || decision.confidence > 1) {
    issues.push(`Invalid confidence: ${decision.confidence} (must be 0-1)`);
  }

  // Validate workflow appropriateness
  if (decision.workflow === 'MASTER_SLAVE' && ragContext.chunks.length < 50) {
    logger.warn(`⚠️ MASTER_SLAVE selected with small context (${ragContext.chunks.length} chunks) - allowing but monitor latency/cost.`);
  }

  if (decision.workflow === 'TEMPORAL' && !decision.metadata?.temporalQuery) {
    issues.push('TEMPORAL workflow without temporal query metadata');
  }

  if (decision.workflow === 'STRUCTURED_EXTRACTION' && ragContext.chunks.length === 0) {
    issues.push('STRUCTURED_EXTRACTION recommended with no chunks');
  }

  // Validate reasoning exists
  if (!decision.reasoning || decision.reasoning.trim().length === 0) {
    issues.push('Missing reasoning in routing decision');
  }

  return {
    valid: issues.length === 0,
    issues
  };
}

/**
 * Cache routing decisions to avoid redundant LLM calls
 */
const routingCache = new Map<string, { decision: RoutingDecision; timestamp: number }>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export async function routeToResponseWorkflowCached(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec
): Promise<RoutingDecision> {
  // Create cache key based on query and context characteristics
  const cacheKey = `${userQuery.trim().toLowerCase()}_${querySpec.intent}_${querySpec.taskType}_${ragContext.chunks.length}`;
  
  const cached = routingCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    logger.info('✅ Using cached routing decision');
    return cached.decision;
  }

  // Get fresh routing decision
  const decision = await routeToResponseWorkflow(userQuery, ragContext, querySpec);
  
  // Cache it
  routingCache.set(cacheKey, {
    decision,
    timestamp: Date.now()
  });

  // Clean up old cache entries (keep cache size manageable)
  if (routingCache.size > 100) {
    const entries = Array.from(routingCache.entries());
    entries.sort((a, b) => b[1].timestamp - a[1].timestamp);
    const toKeep = entries.slice(0, 50);
    routingCache.clear();
    toKeep.forEach(([key, value]) => routingCache.set(key, value));
  }

  return decision;
}

