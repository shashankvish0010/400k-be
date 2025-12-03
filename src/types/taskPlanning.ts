/**
 * Task Planning Types
 * 
 * Defines types for task understanding, planning, and execution
 */

import { QuerySpec } from './queryTransformation';
import { ConversationContext } from './queryTransformation';

/**
 * Task types that the system can handle
 */
export type TaskType = 
  | 'LISTING'           // "all products of X", "list all invoices"
  | 'STRUCTURED_LISTING' // "locate all X and provide, for each Y, Z" - requires sequential sub-tasks
  | 'AGGREGATION'       // "total billing amount", "sum of all costs"
  | 'COMPARISON'        // "compare X and Y", "differences between"
  | 'EXTRACTION'        // "extract invoice details", "get contract terms"
  | 'SUMMARIZATION'     // "summarize case X", "brief overview"
  | 'LOOKUP'            // "find invoice A123", "get document by ID"
  | 'GENERAL_QA'        // General question answering
  | 'FACT'              // Simple factual queries
  | 'RELATIONSHIP'      // Queries about relationships between entities
  | 'APPEARANCE_REQUIREMENT' // Queries about when/how someone must appear
  | 'FILTER_REFINEMENT'  // Stateful follow-up filter queries
  | 'SORT_REFINEMENT'    // Stateful follow-up sort queries
  | 'COMPLEX_FACT';      // Complex factual queries requiring decomposition

/**
 * Retrieval strategy for sub-tasks
 */
export type SearchStrategy = 
  | 'contextual'        // Contextual retrieval (Anthropic's approach)
  | 'multi-query'       // Multi-query RAG
  | 'recursive'         // Recursive RAG
  | 'adaptive'          // Adaptive RAG
  | 'hybrid'            // Hybrid search (vector + BM25)
  | 'ace';              // ACE strategy (Analysis + Context Extraction)

/**
 * High-level retrieval strategy enum
 * Maps task types to appropriate retrieval strategies
 */
export enum RetrievalStrategy {
  SIMPLE_HYBRID = 'simple-hybrid',
  PRIMARY_MULTI_QUERY = 'primary-multi-query',
  ACE_COMPLEX = 'ace-complex'
}

/**
 * Sub-task within a task plan
 */
export interface SubTask {
  step: number;
  description: string;
  searchQuery: string;
  searchStrategy: SearchStrategy;
  extractionNeeded?: boolean;
  aggregationNeeded?: boolean;
  filteringNeeded?: boolean; // Post-retrieval filtering by criteria
  structuredExtractionNeeded?: boolean; // Extract structured data (POs, invoices, etc.)
  formattingNeeded?: boolean; // Format extracted data for output
  dependsOn?: number[]; // Steps this depends on
  metadata?: Record<string, any>; // Additional metadata (entityType, filterCriteria, extractionSchema, etc.)
}

/**
 * Complete task plan
 */
export interface TaskPlan {
  taskType: TaskType;
  subTasks: SubTask[];
  requiresAggregation: boolean;
  requiresMultiStep: boolean;
  estimatedComplexity: 'simple' | 'medium' | 'complex';
  confidence: number; // 0-1 confidence in the plan
  reasoning?: string; // Explanation of the plan
  retrievalStrategy?: RetrievalStrategy; // High-level retrieval strategy
}

/**
 * Task planning result
 */
export interface TaskPlanningResult {
  plan: TaskPlan;
  confidence: number;
  reasoning: string;
}

/**
 * Task execution context
 */
export interface TaskExecutionContext {
  originalQuery: string;
  querySpec: QuerySpec;
  conversationContext?: ConversationContext;
  taskPlan: TaskPlan;
  intermediateResults?: Array<{
    subTask: SubTask;
    results: any[];
    timestamp: Date;
  }>;
}

