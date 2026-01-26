/**
 * Extraction Schema Types
 * 
 * Defines comprehensive extraction schemas to replace the boolean `needsStructuredExtraction` flag.
 * These schemas capture WHAT to extract, HOW to group it, and in WHAT format.
 */

/**
 * Type of extraction needed
 */
export type ExtractionType =
    | 'entity_extraction'      // Extract entities (people, companies, etc.)
    | 'field_extraction'       // Extract structured fields from documents
    | 'relationship_extraction' // Extract relationships between entities
    | 'temporal_extraction'    // Extract timeline/events
    | 'none';                  // No structured extraction needed

/**
 * Output format for extraction results
 */
export type OutputFormat =
    | 'table'        // Tabular format (rows and columns)
    | 'list'         // Simple list
    | 'nested'       // Nested/hierarchical structure
    | 'narrative'    // Natural language narrative
    | 'json'         // Raw JSON
    | 'timeline';    // Timeline/chronological

/**
 * Grouping strategy for nested data
 */
export interface GroupingStrategy {
    primaryGroup: string;     // 'invoice' | 'po' | 'document' | 'date' | 'party'
    secondaryGroup?: string;  // 'part' | 'date' | 'person' | 'event'
    tertiaryGroup?: string;   // For 3-level nested groups
    aggregation?: Array<{
        field: string;
        operation: 'sum' | 'count' | 'list' | 'first' | 'last' | 'min' | 'max';
    }>;
}

/**
 * Entity extraction specification
 */
export interface EntityExtractionSpec {
    entityTypes: string[];  // ['person', 'company', 'product', 'part_number']
    filters?: {
        mustCoOccur?: boolean;      // All entities must appear together
        role?: string;              // e.g., 'employee', 'customer', 'vendor'
        context?: string;           //e.g., 'negotiation', 'transaction'
    };
    deduplicate?: boolean;        // Remove duplicates (default: true)
}

/**
 * Field extraction specification
 */
export interface FieldExtractionSpec {
    entityType: string;  // 'invoice', 'purchase_order', 'contract'
    fields: Array<{
        name: string;      // Field name
        type: 'string' | 'number' | 'date' | 'boolean' | 'array';
        required?: boolean;
        extractionHint?: string;  // Hint for LLM on where/how to find this field
    }>;
    perOccurrence?: boolean;  // Extract for each occurrence (don't deduplicate)
}

/**
 * Relationship extraction specification
 */
export interface RelationshipExtractionSpec {
    relationships: Array<{
        entity1Type: string;  // 'person', 'company', etc.
        entity2Type: string;
        relationshipType: string;  // 'employment', 'transaction', 'ownership', etc.
        bidirectional?: boolean;
    }>;
    includeTimeline?: boolean;
    includeContext?: boolean;  // Include surrounding contextfor each relationship
}

/**
 * Temporal extraction specification
 */
export interface TemporalExtractionSpec {
    events: string[];  // Event types to extract
    entities?: string[];  // Associated entities
    extractTimeline?: boolean;
    groupByPeriod?: 'day' | 'month' | 'year';
}

/**
 * Comprehensive extraction schema
 * Replaces boolean `needsStructuredExtraction` with detailed specifications
 */
export interface ExtractionSchema {
    needed: boolean;
    extractionType: ExtractionType;
    confidence: number;  // 0-1
    reasoning: string;

    // Extraction specifications (one of these based on extractionType)
    entityExtraction?: EntityExtractionSpec;
    fieldExtraction?: FieldExtractionSpec;
    relationshipExtraction?: RelationshipExtractionSpec;
    temporalExtraction?: TemporalExtractionSpec;

    // Output configuration
    grouping?: GroupingStrategy;
    outputFormat?: OutputFormat;

    // Additional metadata
    estimatedComplexity?: 'simple' | 'medium' | 'complex';  // For resource allocation
    requiresMasterSlave?: boolean;  // Whether to use master-slave RAG
}

/**
 * Result of extraction schema inference
 */
export interface ExtractionSchemaInference {
    schema: ExtractionSchema | null;
    confidence: number;
    reasoning: string;
}
