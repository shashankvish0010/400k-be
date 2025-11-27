/**
 * Extraction and Aggregation Types
 * 
 * Defines types for structured data extraction and aggregation
 */

import { SearchResult } from '../services/searchService';

/**
 * Extraction types
 */
export type ExtractionType = 
  | 'amounts'      // Currency amounts, numbers
  | 'dates'        // Dates and timestamps
  | 'entities'     // Named entities (people, organizations, etc.)
  | 'products'     // Product names and descriptions
  | 'custom';       // Custom extraction with schema

/**
 * Extraction request
 */
export interface ExtractionRequest {
  query: string;
  chunks: SearchResult[];
  extractionType: ExtractionType;
  schema?: any; // For custom extraction
  entityType?: string; // For entity extraction
}

/**
 * Extraction result
 */
export interface ExtractionResult {
  extractedData: any; // Type depends on extractionType
  confidence: number; // 0-1 confidence score
  sourceChunks: string[]; // Chunk IDs that contributed to extraction
  metadata?: {
    extractionMethod?: string;
    rawExtractions?: any[];
    validationErrors?: string[];
    entityType?: string;
  };
}

/**
 * Aggregation operation types
 */
export type AggregationOperation = 
  | 'sum'      // Sum numeric values
  | 'avg'      // Average numeric values
  | 'count'    // Count items
  | 'list'     // List all items (with deduplication)
  | 'min'      // Minimum value
  | 'max';     // Maximum value

/**
 * Aggregation request
 */
export interface AggregationRequest {
  extractionResults: ExtractionResult[];
  operation: AggregationOperation;
  field?: string; // For nested data
}

/**
 * Aggregation result
 */
export interface AggregationResult {
  result: any; // Type depends on operation
  operation: AggregationOperation;
  inputCount: number;
  outputCount: number;
  metadata?: {
    skippedItems?: number;
    errors?: string[];
  };
}

