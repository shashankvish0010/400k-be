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
  workflow: 'TEMPORAL' | 'STRUCTURED_EXTRACTION' | 'MASTER_SLAVE' | 'RECURSIVE_LLM' | 'REPL_RLM' | 'DIRECT';
  confidence: number;
  reasoning: string;
  metadata?: {
    temporalQuery?: TemporalQuery;
    needsStructuredFields?: string[];
    complexityScore?: number;
    forcedBySize?: boolean;
    queryType?: string;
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

  // ✅ DISABLE MASTER_SLAVE if environment variable is set (for RLM testing)
  const DISABLE_MASTER_SLAVE = process.env.DISABLE_MASTER_SLAVE === 'true';
  if (DISABLE_MASTER_SLAVE) {
    logger.info('🔄 DISABLE_MASTER_SLAVE=true: Master-Slave disabled, routing to RLM', {
      query: userQuery.substring(0, 100),
      chunkCount: ragContext.chunks.length,
      documentCount: ragContext.documents.length
    });
  }

  logger.info('🧠 Routing to tool-calling RLM workflow', {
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

  // ✅ HARD OVERRIDE: Force distributed processing for large contexts that exceed DIRECT workflow limits
  // DIRECT workflow cannot handle contexts >500 chunks or >500k tokens due to token limits
  // Route to RLM (if enabled) or MASTER_SLAVE (if RLM disabled)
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

    // Route to RLM if Master-Slave is disabled, otherwise use Master-Slave
    const targetWorkflow = DISABLE_MASTER_SLAVE ? 'RECURSIVE_LLM' : 'MASTER_SLAVE';

    logger.info(`🎯 HARD OVERRIDE: Large context detected - forcing ${targetWorkflow} to prevent token limit errors`, {
      chunkCount,
      estimatedTokens,
      maxChunksForDirect: MAX_CHUNKS_FOR_DIRECT,
      maxTokensForDirect: MAX_TOKENS_FOR_DIRECT,
      exceedsChunkLimit,
      exceedsTokenLimit,
      masterSlaveDisabled: DISABLE_MASTER_SLAVE,
      reason
    });

    return {
      workflow: targetWorkflow,
      confidence: 0.95,
      reasoning: DISABLE_MASTER_SLAVE
        ? `${reason}. RECURSIVE_LLM workflow uses recursive decomposition to handle unlimited context size (Master-Slave disabled).`
        : `${reason}. MASTER_SLAVE workflow distributes chunks across multiple slave agents to stay within token limits.`,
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

  // HARD OVERRIDE: Force distributed processing for complex structured queries (even on medium contexts)
  // This ensures comprehensive aggregation for queries asking for "all/every" with multiple fields
  // Route to RLM (if enabled) or MASTER_SLAVE (if RLM disabled)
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

  if (isComplexStructuredQuery && !DISABLE_MASTER_SLAVE) {
    // Only route to Master-Slave if not disabled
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
  } else if (isComplexStructuredQuery && DISABLE_MASTER_SLAVE) {
    // Route to RLM if Master-Slave is disabled
    logger.info('🔄 HARD OVERRIDE: Complex structured query detected - routing to RLM (Master-Slave disabled)', {
      hasAllEvery,
      hasMultipleFields,
      requiresCrossReference,
      chunkCount,
      isExhaustive
    });
    return {
      workflow: 'RECURSIVE_LLM',
      confidence: 0.95,
      reasoning: `Query asks for comprehensive extraction ("all/every") with multiple fields (${hasMultipleFields ? 'multiple fields detected' : ''}${requiresCrossReference ? ', cross-referencing required' : ''}) and context size ${chunkCount} (exhaustive=${isExhaustive}). RECURSIVE_LLM will handle this with recursive decomposition (Master-Slave disabled).`,
      metadata: {
        complexityScore: 0.9,
        needsStructuredFields: ['part_number', 'quantity', 'manufacturer', 'amount']
      }
    };
  }

  // Default to RECURSIVE_LLM (tool-calling) for all other queries
  // This workflow uses LLM function calling with structured tools for precise extraction
  logger.info('🔧 Defaulting to RECURSIVE_LLM (tool-calling) workflow', {
    chunkCount: ragContext.chunks.length,
    documentCount: ragContext.documents.length,
    taskType: querySpec.taskType
  });

  return {
    workflow: 'RECURSIVE_LLM',
    confidence: 0.9,
    reasoning: 'Using tool-calling RLM workflow for reliable structured extraction with precise prompts',
    metadata: {
      complexityScore: 0.7,
      queryType: querySpec.taskType || 'extraction'
    }
  };
}


/* Keeping LLM-based routing logic below for reference, but not using it by default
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

### 3. RECURSIVE_LLM
Use when:
- Context is VERY large (${chunkCount >= 200 ? 'YES - ' + chunkCount + ' chunks' : 'NO - ' + chunkCount + ' chunks'}) - scales to 10M+ tokens
- Query requires comprehensive analysis across massive document sets
- Traditional MASTER_SLAVE times out or hits API limits
- Need cost-effective processing of large contexts (50% cheaper than MASTER_SLAVE)
- Query benefits from recursive task decomposition
- **CRITICAL**: For contexts >200 chunks OR when MASTER_SLAVE previously failed → Use RECURSIVE_LLM

### 4. MASTER_SLAVE
Use when:
- Context is large (${chunkCount >= 50 ? 'YES - ' + chunkCount + ' chunks' : 'NO - ' + chunkCount + ' chunks'}) AND query requires comprehensive extraction
- Query asks for "all" or "every" with multiple fields (part numbers, quantities, manufacturers, amounts)
- Query requires cross-referencing across documents (invoices + packing lists + shipping docs)
- Query is complex and requires iterative refinement
- Multiple perspectives or deep analysis needed
- Query requires exhaustive exploration and comprehensive aggregation
- **CRITICAL**: For structured queries with large context that need comprehensive extraction → Use MASTER_SLAVE (better aggregation than STRUCTURED_EXTRACTION)

### 5. DIRECT
Use when:
- Query is straightforward and can be answered directly from context
- Context is manageable (${chunkCount < 50 ? 'YES' : 'NO'})
- No special processing needed (not temporal, not structured extraction, not complex enough for master-slave or RLM)

## Decision Criteria (FOLLOW IN ORDER):

1. **Temporal Reasoning**: Does the query ask about "what happened after/before/when" with event sequences?
   - YES → TEMPORAL
   - NO → Continue
   - **IMPORTANT**: "Purchase order" is NOT temporal - it's a document type

2. **Very Large Context Check** (CHECK THIS FIRST):
   - Is context VERY large (${chunkCount >= 200 ? 'YES - ' + chunkCount + ' chunks' : 'NO - ' + chunkCount + ' chunks'})?
   - **IF context >= 200 chunks → RECURSIVE_LLM** (better scalability, cost, and no timeouts)
   - NO → Continue to step 3

3. **Complexity & Context Size**:
   - Does the query ask for "all", "every", or "each"?
   - AND does it require multiple fields (part numbers, quantities, manufacturers, amounts, prices)?
   - AND does it require cross-referencing (invoices + packing lists, documents + related records)?
   - AND is context large (${chunkCount >= 50 ? 'YES - ' + chunkCount + ' chunks' : 'NO - ' + chunkCount + ' chunks'})?
   - **IF ALL ABOVE ARE TRUE → MASTER_SLAVE** (DO NOT use STRUCTURED_EXTRACTION - MASTER_SLAVE is better for comprehensive aggregation)
   - **IF context >= 50 chunks AND query asks for comprehensive extraction → MASTER_SLAVE**
   - **IF query requires cross-referencing across documents → MASTER_SLAVE**
   - NO → Continue to step 4

4. **Structured Data Extraction** (ONLY if step 3 did NOT trigger MASTER_SLAVE):
   - Does the query ask for specific fields (numbers, dates, amounts) to be extracted and listed?
   - **ONLY use STRUCTURED_EXTRACTION if:**
     * Context is small (< 50 chunks)
     * Query is simple (single field or simple list, no cross-referencing)
     * Query does NOT ask for "all/every" comprehensively
   - **DO NOT use STRUCTURED_EXTRACTION if query asks for "all/every" with multiple fields - use MASTER_SLAVE instead**
   - YES (and simple) → STRUCTURED_EXTRACTION
   - NO → Continue

5. **Default**: Use DIRECT for straightforward queries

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
  "workflow": "TEMPORAL" | "STRUCTURED_EXTRACTION" | "MASTER_SLAVE" | "RECURSIVE_LLM" | "DIRECT",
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
    const validWorkflows = ['TEMPORAL', 'STRUCTURED_EXTRACTION', 'MASTER_SLAVE', 'RECURSIVE_LLM', 'DIRECT'];
    let workflow = validWorkflows.includes(parsed.workflow)
      ? parsed.workflow
      : 'DIRECT'; // Fallback to DIRECT if invalid

    // ✅ Override MASTER_SLAVE to RECURSIVE_LLM if Master-Slave is disabled
    const DISABLE_MASTER_SLAVE = process.env.DISABLE_MASTER_SLAVE === 'true';
    if (workflow === 'MASTER_SLAVE' && DISABLE_MASTER_SLAVE) {
      logger.info('🔄 Overriding LLM routing decision: MASTER_SLAVE → RECURSIVE_LLM (Master-Slave disabled)');
      workflow = 'RECURSIVE_LLM';
    }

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
  const validWorkflows = ['TEMPORAL', 'STRUCTURED_EXTRACTION', 'MASTER_SLAVE', 'RECURSIVE_LLM', 'REPL_RLM', 'DIRECT'];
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
  querySpec: QuerySpec,
  tenantId?: string
): Promise<RoutingDecision> {
  // Risk 5 fix: Cache key must include tenantId AND a document-set fingerprint.
  // Previously used only chunkCount — two different tenants with the same query and same
  // number of chunks (but different actual documents) would get each other's cached routing.
  // Also prevents stale cache hits when new documents are ingested between queries.
  const docFingerprint = ragContext.chunks
    .slice(0, 5)
    .map(c => c.doc_id || '')
    .join(':');
  const cacheKey = [
    tenantId || 'no-tenant',
    userQuery.trim().toLowerCase().substring(0, 120),
    querySpec.intent,
    querySpec.taskType,
    ragContext.chunks.length,
    docFingerprint
  ].join('|');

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

/**
 * Detect if a query would benefit from REPL-based RLM execution
 * REPL is better for: calculations, filtering with conditions, pattern matching, cross-referencing
 */
function detectReplNeed(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec
): {
  shouldUseRepl: boolean;
  reason: string;
  confidence: number;
  queryType?: string;
} {
  const queryLower = userQuery.toLowerCase();

  // 1. Calculation queries (REPL is much better for math)
  const hasCalculation = /\b(calculate|total|sum|average|mean|count|add up|multiply|divide)\b/.test(queryLower);
  const hasMathOperators = /[+\-*/]|greater than|less than|more than|>=|<=|>|</.test(userQuery);

  if (hasCalculation || hasMathOperators) {
    return {
      shouldUseRepl: true,
      reason: 'Query requires calculations or mathematical operations. REPL can use Python for accurate math instead of relying on LLM arithmetic.',
      confidence: 0.9,
      queryType: 'calculation'
    };
  }

  // 2. Conditional filtering (where X > Y, if X then Y)
  const hasConditionalFilter = /\b(where|if|when)\b.*\b(greater|less|more|fewer|above|below|exceeds|than)\b/.test(queryLower);
  const hasComparisonOperator = />=|<=|>|<|!=|==/.test(userQuery);

  if (hasConditionalFilter || hasComparisonOperator) {
    return {
      shouldUseRepl: true,
      reason: 'Query requires conditional filtering (e.g., "where amount > 1000"). REPL can filter programmatically before calling sub-LLMs, saving tokens and improving accuracy.',
      confidence: 0.85,
      queryType: 'conditional_filter'
    };
  }

  // 3. Pattern matching / Regex queries
  const hasPatternMatching = /\b(pattern|format|regex|match|starts with|ends with|contains)\b/.test(queryLower);
  const hasFormatSpecification = /\b(INV-\d+|PO-\d+|\d{4}-\d{2}-\d{2})\b/.test(userQuery);

  if (hasPatternMatching || hasFormatSpecification) {
    return {
      shouldUseRepl: true,
      reason: 'Query involves pattern matching or format validation. REPL can use regex for precise matching instead of relying on LLM pattern recognition.',
      confidence: 0.8,
      queryType: 'pattern_matching'
    };
  }

  // 4. Cross-referencing with complex logic
  const hasCrossReference = /\b(match|compare|cross-reference|link|associate|correlate)\b/.test(queryLower);
  const hasMultipleDocTypes = (queryLower.match(/\b(invoice|purchase order|packing list|shipping|receipt)\b/g) || []).length >= 2;

  if (hasCrossReference && hasMultipleDocTypes) {
    return {
      shouldUseRepl: true,
      reason: 'Query requires cross-referencing between multiple document types. REPL can build data structures (dicts, sets) for efficient matching.',
      confidence: 0.85,
      queryType: 'cross_reference'
    };
  }

  // 5. Deduplication / Uniqueness
  const needsDeduplication = /\b(unique|distinct|deduplicate|no duplicates|without duplicates)\b/.test(queryLower);

  if (needsDeduplication) {
    return {
      shouldUseRepl: true,
      reason: 'Query requires deduplication. REPL can use Python sets for accurate deduplication instead of relying on LLM.',
      confidence: 0.9,
      queryType: 'deduplication'
    };
  }

  // 6. Aggregation by category/group
  const hasAggregation = /\b(group by|by manufacturer|by category|by type|per document|for each)\b/.test(queryLower);

  if (hasAggregation && ragContext.chunks.length > 50) {
    return {
      shouldUseRepl: true,
      reason: 'Query requires grouping/aggregation across large context. REPL can use Python data structures for efficient grouping.',
      confidence: 0.8,
      queryType: 'aggregation'
    };
  }

  // Default: Use Tool-Use RLM for simple queries
  return {
    shouldUseRepl: false,
    reason: 'Query is suitable for Tool-Use RLM',
    confidence: 0.7
  };
}
