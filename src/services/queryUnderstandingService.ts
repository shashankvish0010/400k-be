/**
 * Query Understanding Service
 * 
 * Provides comprehensive query understanding that goes beyond simple routing.
 * Maps queries to complete execution plans including retrieval, extraction,
 * aggregation, and response strategies.
 * 
 * This addresses the core architectural gap: the system now understands queries
 * like a human would, not just classifying them into buckets.
 */

import { QuerySpec } from '../types/queryTransformation';
import { RetrievalStrategy } from '../types/taskPlanning';
import { ExtractionSchema, ExtractionType, OutputFormat } from '../types/extractionSchema';
import { inferExtractionSchema } from './extractionSchemaService';
import logger from '../utils/logger';

/**
 * Query type classification (more granular than intent)
 */
export type QueryType =
    | 'structured_extraction'    // Extract structured fields from documents
    | 'entity_listing'          // List all entities (people, companies, products)
    | 'relationship'            // Understand relationships between entities
    | 'temporal'                // Timeline or temporal reasoning
    | 'cross_reference'         // Cross-reference multiple entities/documents
    | 'document_location'       // Find specific documents
    | 'factual_lookup'          // Simple factual question
    | 'summarization'           // Summarize information
    | 'verification'            // Verify existence or check facts
    | 'comparison'              // Compare entities or documents
    | 'trend_analysis';         // Analyze trends or patterns

/**
 * Retrieval strategy (extends RetrievalStrategy from taskPlanning)
 */
export type RetrievalStrategyType =
    | 'deterministic'   // Filter-based, no vector search
    | 'semantic'        // Vector search
    | 'hybrid'          // Both vector + filters
    | 'exhaustive'      // Retrieve all matching documents
    | 'ace';            // ACE strategy with sub-questions

/**
 * Aggregation strategy
 */
export type AggregationStrategy =
    | 'none'            // No aggregation
    | 'simple_list'     // Simple list
    | 'nested_group'    // Nested grouping
    | 'timeline'        // Chronological timeline
    | 'relationship_graph';  // Relationship network

/**
 * Response strategy
 */
export type ResponseStrategy =
    | 'direct'          // Direct response generation
    | 'master_slave'    // Master-slave RAG for large datasets
    | 'temporal_reasoning'  // Temporal reasoning module
    | 'narrative';      // Narrative generation

/**
 * Execution plan - complete plan for processing query
 */
export interface ExecutionPlan {
    retrieval: {
        strategy: RetrievalStrategyType;
        maxResults?: number;
        useFilters?: boolean;
        useVectorSearch?: boolean;
    };
    extraction: {
        needed: boolean;
        schema?: ExtractionSchema;
    };
    aggregation: {
        strategy: AggregationStrategy;
        grouping?: any;  // Grouping configuration
    };
    response: {
        strategy: ResponseStrategy;
        outputFormat?: OutputFormat;
    };
}

/**
 * Comprehensive query understanding result
 */
export interface QueryUnderstanding {
    queryType: QueryType;
    confidence: number;
    reasoning: string;

    // Decomposed sub-intents
    subIntents: Array<{
        intent: string;
        entities: string[];
        fields: string[];
        priority: number;
    }>;

    // Complete execution plan
    executionPlan: ExecutionPlan;

    // Gap detection
    missingInformation?: string[];
    ambiguities?: string[];

    // Estimated complexity
    complexity: 'simple' | 'medium' | 'complex' | 'very_complex';
}

/**
 * Understand query comprehensively like a human would
 * 
 * @param query - User query string
 * @param querySpec - QuerySpec from query transformation
 * @returns Comprehensive query understanding
 */
export async function understandQuery(
    query: string,
    querySpec: QuerySpec
): Promise<QueryUnderstanding> {
    logger.info('🧠 Starting comprehensive query understanding:', {
        query: query.substring(0, 100),
        intent: querySpec.intent,
        taskType: querySpec.taskType
    });

    // 1. Classify query type (more granular than intent)
    const queryType = classifyQueryType(query, querySpec);

    // 2. Decompose into sub-intents
    const subIntents = decomposeSubIntents(query, querySpec);

    // 3. Infer extraction schema
    const extractionInference = await inferExtractionSchema(querySpec);

    // 4. Build execution plan
    const executionPlan = buildExecutionPlan(queryType, querySpec, extractionInference.schema);

    // 5. Detect gaps and ambiguities
    const { missingInfo, ambiguities } = detectGapsAndAmbiguities(query, querySpec);

    // 6. Estimate complexity
    const complexity = estimateComplexity(queryType, querySpec, executionPlan);

    const understanding: QueryUnderstanding = {
        queryType,
        confidence: 0.85,  // TODO: Calculate based on various factors
        reasoning: `Query type: ${queryType}, Execution: ${executionPlan.retrieval.strategy} → ${executionPlan.extraction.needed ? extractionInference.schema?.extractionType : 'no extraction'} → ${executionPlan.response.strategy}`,
        subIntents,
        executionPlan,
        missingInformation: missingInfo,
        ambiguities,
        complexity
    };

    logger.info('✅ Query understanding complete:', {
        queryType: understanding.queryType,
        retrievalStrategy: understanding.executionPlan.retrieval.strategy,
        extractionNeeded: understanding.executionPlan.extraction.needed,
        responseStrategy: understanding.executionPlan.response.strategy,
        complexity: understanding.complexity
    });

    return understanding;
}

/**
 * Classify query type based on patterns and intent
 */
function classifyQueryType(query: string, querySpec: QuerySpec): QueryType {
    const lowerQuery = query.toLowerCase();

    // Structured extraction patterns
    if (/\b(for each|provide.*(for each|per)|list all.*with|show.*with fields)\b/i.test(query)) {
        return 'structured_extraction';
    }

    // Entity listing patterns
    if (/\b(all (employees|customers|vendors|products|people)|list (all|every))\b/i.test(query)) {
        return 'entity_listing';
    }

    // Relationship patterns
    if (/\b(involvement|relationship|negotiat|participation|between)\b/i.test(query) &&
        (querySpec.parties?.length || 0) >= 2) {
        return 'relationship';
    }

    // Temporal patterns
    if (/\b(after|before|during|timeline|when did|what happen|what hapen|event sequence)\b/i.test(query)) {
        return 'temporal';
    }

    // Cross-reference patterns
    if (/(reference|referencing|that mention|cross-reference)/i.test(query) &&
        (querySpec.exactIdentifiers?.length || 0) > 1) {
        return 'cross_reference';
    }

    // Verification patterns
    if (/\b(is there|do you have|exists|does.*exist)\b/i.test(query)) {
        return 'verification';
    }

    // Factual lookup patterns
    if (/\b(what is|who is|when|where|how many)\b/i.test(query)) {
        return 'factual_lookup';
    }

    // Document location patterns
    if (/\b(find|locate|show me).*document/i.test(query)) {
        return 'document_location';
    }

    // Fallback based on task type (only valid types)
    if (querySpec.taskType === 'EXTRACTION') return 'structured_extraction';
    if (querySpec.taskType === 'LOOKUP') return 'factual_lookup';
    if (querySpec.taskType === 'SUMMARIZATION') return 'summarization';

    // Default
    return 'factual_lookup';
}

/**
 * Decompose query into sub-intents
 */
function decomposeSubIntents(
    query: string,
    querySpec: QuerySpec
): Array<{ intent: string; entities: string[]; fields: string[]; priority: number }> {
    const subIntents: Array<{ intent: string; entities: string[]; fields: string[]; priority: number }> = [];

    // Primary intent - always include
    subIntents.push({
        intent: querySpec.intent || 'GENERAL_QA',
        entities: querySpec.parties || [],
        fields: [],
        priority: 1
    });

    // If query has cross-references, add secondary intent
    if ((querySpec.exactIdentifiers?.length || 0) > 0) {
        subIntents.push({
            intent: 'REFERENCE_LOOKUP',
            entities: querySpec.exactIdentifiers || [],
            fields: [],
            priority: 2
        });
    }

    return subIntents;
}

/**
 * Build execution plan based on query understanding
 */
function buildExecutionPlan(
    queryType: QueryType,
    querySpec: QuerySpec,
    extractionSchema: ExtractionSchema | null
): ExecutionPlan {
    // Default plan
    const plan: ExecutionPlan = {
        retrieval: {
            strategy: 'semantic',
            maxResults: 50,
            useFilters: true,
            useVectorSearch: true
        },
        extraction: {
            needed: extractionSchema !== null,
            schema: extractionSchema || undefined
        },
        aggregation: {
            strategy: 'none'
        },
        response: {
            strategy: 'direct',
            outputFormat: extractionSchema?.outputFormat
        }
    };

    // Customize based on query type
    switch (queryType) {
        case 'structured_extraction':
            plan.retrieval.strategy = 'deterministic';
            plan.retrieval.useVectorSearch = false;
            plan.retrieval.maxResults = 5000;  // High limit for exhaustive
            plan.aggregation.strategy = extractionSchema?.grouping ? 'nested_group' : 'simple_list';
            plan.response.strategy = 'master_slave';  // Use master-slave for structured extraction
            break;

        case 'entity_listing':
            plan.retrieval.strategy = 'semantic';
            plan.aggregation.strategy = 'simple_list';
            plan.response.strategy = 'direct';
            break;

        case 'relationship':
            plan.retrieval.strategy = 'semantic';
            plan.aggregation.strategy = 'relationship_graph';
            plan.response.strategy = 'narrative';
            break;

        case 'temporal':
            plan.retrieval.strategy = 'semantic';
            plan.aggregation.strategy = 'timeline';
            plan.response.strategy = 'temporal_reasoning';
            break;

        case 'cross_reference':
            plan.retrieval.strategy = 'deterministic';
            plan.retrieval.useVectorSearch = false;
            plan.aggregation.strategy = 'simple_list';
            plan.response.strategy = 'master_slave';
            break;

        case 'factual_lookup':
        case 'verification':
            plan.retrieval.strategy = 'hybrid';
            plan.retrieval.maxResults = 10;
            plan.response.strategy = 'direct';
            break;

        case 'document_location':
            plan.retrieval.strategy = 'hybrid';
            plan.retrieval.maxResults = 20;
            plan.response.strategy = 'direct';
            break;
    }

    // Override based on QuerySpec characteristics
    if (querySpec.retrievalCharacteristics?.requiresExhaustiveRetrieval) {
        plan.retrieval.strategy = 'exhaustive';
        plan.retrieval.maxResults = querySpec.retrievalCharacteristics.maxRetrievalSize || 5000;
    }

    if (querySpec.retrievalCharacteristics?.useDeterministicMode) {
        plan.retrieval.strategy = 'deterministic';
        plan.retrieval.useVectorSearch = false;
    }

    return plan;
}

/**
 * Detect gaps and ambiguities in query
 */
function detectGapsAndAmbiguities(
    query: string,
    querySpec: QuerySpec
): { missingInfo: string[]; ambiguities: string[] } {
    const missingInfo: string[] = [];
    const ambiguities: string[] = [];

    // Check for vague references
    if (/\b(it|that|those|them)\b/i.test(query) && !querySpec.doc_refs) {
        ambiguities.push('Query contains vague references without context');
    }

    // Check for missing date range when temporal query
    if (/\b(when|timeline|during|period)\b/i.test(query) && !querySpec.date_range) {
        missingInfo.push('Date range not specified for temporal query');
    }

    // Check for ambiguous entities
    if (querySpec.parties && querySpec.parties.length > 3) {
        ambiguities.push('Multiple entities mentioned - may need clarification on which to prioritize');
    }

    return { missingInfo, ambiguities };
}

/**
 * Estimate query complexity
 */
function estimateComplexity(
    queryType: QueryType,
    querySpec: QuerySpec,
    executionPlan: ExecutionPlan
): 'simple' | 'medium' | 'complex' | 'very_complex' {
    let complexityScore = 0;

    // Query type complexity
    const typeComplexity: Record<QueryType, number> = {
        factual_lookup: 1,
        verification: 1,
        document_location: 2,
        entity_listing: 2,
        structured_extraction: 3,
        cross_reference: 3,
        temporal: 3,
        relationship: 4,
        summarization: 3,
        comparison: 4,
        trend_analysis: 4
    };
    complexityScore += typeComplexity[queryType] || 2;

    // Extraction complexity
    if (executionPlan.extraction.needed) {
        complexityScore += 2;
        if (executionPlan.extraction.schema?.grouping) {
            complexityScore += 2;  // Nested grouping adds complexity
        }
    }

    // Aggregation complexity
    if (executionPlan.aggregation.strategy === 'nested_group') complexityScore += 2;
    if (executionPlan.aggregation.strategy === 'relationship_graph') complexityScore += 3;
    if (executionPlan.aggregation.strategy === 'timeline') complexityScore += 2;

    // Response complexity
    if (executionPlan.response.strategy === 'master_slave') complexityScore += 2;
    if (executionPlan.response.strategy === 'temporal_reasoning') complexityScore += 3;

    // Number of entities
    if ((querySpec.parties?.length || 0) > 2) complexityScore += 1;
    if ((querySpec.exactIdentifiers?.length || 0) > 3) complexityScore += 1;

    // Map score to complexity level
    if (complexityScore <= 3) return 'simple';
    if (complexityScore <= 6) return 'medium';
    if (complexityScore <= 10) return 'complex';
    return 'very_complex';
}

/**
 * Check if query needs entity co-occurrence (ALL entities must be present)
 */
export function requiresEntityCoOccurrence(query: string): boolean {
    // Patterns that indicate ALL entities must co-occur
    const coOccurrencePatterns = [
        /\ball\s+(three|four|five|\d+)\s+(people|persons|entities|companies)/i,
        /mention.*all\s+of/i,
        /document.*with.*and.*and/i,  // "document with X and Y and Z"
        /\bthat\s+mention.*,.*,\s*and/i  // "that mention X, Y, and Z"
    ];

    return coOccurrencePatterns.some(pattern => pattern.test(query));
}
