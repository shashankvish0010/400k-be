/**
 * Extraction Schema Inference Service
 * 
 * Infers comprehensive extraction schemas from QuerySpec and user queries.
 * Replaces the boolean `needsStructuredExtraction` with detailed schema.
 */

import { QuerySpec } from '../types/queryTransformation';
import {
    ExtractionSchema,
    ExtractionSchemaInference,
    ExtractionType,
    OutputFormat,
    GroupingStrategy
} from '../types/extractionSchema';
import { ChatResponse } from './aiService';
import { callWithRetry } from '../utils/llmClient';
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
 * Build prompt for extraction schema inference
 */
function buildExtractionSchemaPrompt(
    query: string,
    querySpec: QuerySpec
): string {
    const hasExactIdentifiers = (querySpec.exactIdentifiers?.length || 0) > 0;
    const identifiers = hasExactIdentifiers ? querySpec.exactIdentifiers?.join(', ') : 'None';
    const intent = querySpec.intent || 'GENERAL_QA';
    const taskType = querySpec.taskType || 'unknown';
    const needsStructuredOutput = querySpec.retrievalCharacteristics?.needsStructuredOutput || false;

    return `You are an expert at understanding data extraction requirements from user queries.

## User Query:
"${query}"

## Query Context:
- Intent: ${intent}
- Task Type: ${taskType}
- Has Exact Identifiers: ${hasExactIdentifiers ? 'Yes - ' + identifiers : 'No'}
- Needs Structured Output (flag): ${needsStructuredOutput}

## Your Task:
Analyze the query and determine if structured extraction is needed. If yes, provide a comprehensive extraction schema.

## Extraction Types:
1. **entity_extraction**: Extract entities (people, companies, products, etc.)
   - Example: "Find all employee names"
   - Example: "Who were customers of Company X"

2. **field_extraction**: Extract structured fields from documents
   - Example: "For each invoice, provide invoice number, total, and PO number"
   - Example: "Show part numbers with quantities and prices"

3. **relationship_extraction**: Extract relationships between entities
   - Example: "Who negotiated the agreement between Company A and Company B"
   - Example: "Tell me about X's involvement with Y"

4. **temporal_extraction**: Extract timeline/events
   - Example: "What happened after event X"
   - Example: "Timeline of transactions between A and B"

5. **none**: No structured extraction needed
   - Example: "What is the total in invoice X" (simple lookup)
   - Example: "Show me document Y" (just finding doc)

## Output Formats:
- **table**: Rows and columns (for "for each", "list all with fields")
- **list**: Simple list (for "all employees", "all documents")
- **nested**: Hierarchical (for "for each PO, show parts with quantities")
- **narrative**: Natural language (for "tell me about")
- **timeline**: Chronological (for "what happened", "timeline")

## Grouping (for nested extraction):
- **No grouping**: Flat list
- **Single-level**: Group by invoice, PO, document, etc.
- **Two-level**: Group by PO, then by part within each PO
- **Three-level**: Rare, but possible (e.g., by date, then company, then product)

## Critical Rules:
1. If query asks to "find" or "locate" **without field extraction**, it's NOT structured extraction
2. If query asks "for each X, provide A, B, C", it IS field_extraction with grouping
3. If query asks "all employees" or "all customers", it's entity_extraction
4. If query asks about relationships ("involvement", "who negotiated"), it's relationship_extraction
5. Use **perOccurrence: true** if query says "for each occurrence" (don't deduplicate)

## Return JSON:
{
  "needed": true or false,
  "extractionType": "entity_extraction" | "field_extraction" | "relationship_extraction" | "temporal_extraction" | "none",
  "confidence": 0.0-1.0,
  "reasoning": "Why extraction is/isn't needed and why this type",
  
  // If needed=true, include ONE of these based on extractionType:
  "entityExtraction": {
    "entityTypes": ["person", "company"],
    "filters": {
      "mustCoOccur": true,
      "role": "employee"
    },
    "deduplicate": true
  },
  
  "fieldExtraction": {
    "entityType": "invoice",
    "fields": [
      { "name": "invoiceNumber", "type": "string", "required": true },
      { "name": "total", "type": "number", "required": true }
    ],
    "perOccurrence": false
  },
  
  "relationshipExtraction": {
    "relationships": [
      {
        "entity1Type": "person",
        "entity2Type": "company",
        "relationshipType": "employment"
      }
    ],
    "includeTimeline": true
  },
  
  "temporalExtraction": {
    "events": ["return", "action"],
    "entities": ["Yim", "Airtech"],
    "extractTimeline": true
  },
  
  // Output configuration
  "grouping": {
    "primaryGroup": "invoice",
    "secondaryGroup": "part",
    "aggregation": [
      { "field": "quantity", "operation": "sum" }
    ]
  },
  "outputFormat": "table" | "list" | "nested" | "narrative" | "timeline",
  "estimatedComplexity": "simple" | "medium" | "complex",
  "requiresMasterSlave": true or false
}

Return ONLY valid JSON, no other text.`;
}

/**
 * Parse extraction schema from LLM response
 */
function parseExtractionSchema(responseText: string): ExtractionSchemaInference {
    try {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
            return {
                schema: null,
                confidence: 0.3,
                reasoning: 'No JSON found in response'
            };
        }

        const parsed = JSON.parse(jsonMatch[0]);

        // If extraction not needed, return null schema
        if (!parsed.needed) {
            return {
                schema: null,
                confidence: parsed.confidence || 0.9,
                reasoning: parsed.reasoning || 'No structured extraction needed'
            };
        }

        // Build schema
        const schema: ExtractionSchema = {
            needed: true,
            extractionType: parsed.extractionType || 'field_extraction',
            confidence: Math.max(0, Math.min(1, parsed.confidence || 0.7)),
            reasoning: parsed.reasoning || 'Extraction schema inferred',
            grouping: parsed.grouping,
            outputFormat: parsed.outputFormat || 'table',
            estimatedComplexity: parsed.estimatedComplexity || 'medium',
            requiresMasterSlave: parsed.requiresMasterSlave !== false  // Default true
        };

        // Add type-specific extraction spec
        if (parsed.entityExtraction) {
            schema.entityExtraction = parsed.entityExtraction;
        }
        if (parsed.fieldExtraction) {
            schema.fieldExtraction = parsed.fieldExtraction;
        }
        if (parsed.relationshipExtraction) {
            schema.relationshipExtraction = parsed.relationshipExtraction;
        }
        if (parsed.temporalExtraction) {
            schema.temporalExtraction = parsed.temporalExtraction;
        }

        return {
            schema,
            confidence: schema.confidence,
            reasoning: schema.reasoning
        };
    } catch (error) {
        logger.error('Failed to parse extraction schema:', error);
        return {
            schema: null,
            confidence: 0.3,
            reasoning: 'Failed to parse LLM response'
        };
    }
}

/**
 * Infer extraction schema from QuerySpec using LLM
 * 
 * @param querySpec - QuerySpec from query transformation
 * @returns ExtractionSchemaInference with detailed schema or null
 */
export async function inferExtractionSchema(
    querySpec: QuerySpec
): Promise<ExtractionSchemaInference> {
    // Quick checks for explicit flags
    if (querySpec.retrievalCharacteristics?.needsStructuredOutput === false) {
        return {
            schema: null,
            confidence: 1.0,
            reasoning: 'Explicitly flagged as not needing structured output'
        };
    }

    if (querySpec.taskType === 'STRUCTURED_LISTING') {
        // For STRUCTURED_LISTING, build schema based on QuerySpec
        const schema: ExtractionSchema = {
            needed: true,
            extractionType: 'field_extraction',
            confidence: 0.95,
            reasoning: 'Task type is STRUCTURED_LISTING',
            fieldExtraction: {
                entityType: 'document',
                fields: [],  // Will be inferred from query
                perOccurrence: true
            },
            outputFormat: 'table',
            estimatedComplexity: 'medium',
            requiresMasterSlave: true
        };

        return {
            schema,
            confidence: 0.95,
            reasoning: 'Built schema from STRUCTURED_LISTING task type'
        };
    }

    // Use LLM to infer schema
    try {
        const query = querySpec.query_text || '';
        const prompt = buildExtractionSchemaPrompt(query, querySpec);

        const service = await getAIService();
        const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
        const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '500', 10);

        const response = await callWithRetry<ChatResponse>(
            () => service.chat([
                { role: 'user', content: prompt }
            ], {
                maxTokens: 1000,
                temperature: 0.1,  // Low temperature for consistent schema inference
                operation: 'schema-inference'
            }),
            'extraction schema inference',
            {
                maxRetries,
                initialDelay,
                maxDelay: 5000,
                backoffFactor: 2
            }
        );

        const result = parseExtractionSchema(response.text);

        logger.info('🧠 Extraction schema inference:', {
            needed: result.schema !== null,
            extractionType: result.schema?.extractionType,
            outputFormat: result.schema?.outputFormat,
            hasGrouping: !!result.schema?.grouping,
            confidence: result.confidence,
            reasoning: result.reasoning?.substring(0, 100)
        });

        return result;
    } catch (error) {
        logger.error('❌ Extraction schema inference failed:', error);
        return {
            schema: null,
            confidence: 0.3,
            reasoning: 'LLM inference failed'
        };
    }
}

/**
 * Enhanced version of isStructuredExtractionNeeded that returns schema
 * Backward compatible: returns { needed: boolean, schema?: ExtractionSchema }
 */
export async function inferStructuredExtraction(
    querySpec: QuerySpec
): Promise<{
    needed: boolean;
    schema?: ExtractionSchema;
}> {
    const inference = await inferExtractionSchema(querySpec);
    return {
        needed: inference.schema !== null,
        schema: inference.schema || undefined
    };
}
