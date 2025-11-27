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
  | 'AGGREGATION'       // "total billing amount", "sum of all costs"
  | 'COMPARISON'        // "compare X and Y", "differences between"
  | 'EXTRACTION'        // "extract invoice details", "get contract terms"
  | 'SUMMARIZATION'     // "summarize case X", "brief overview"
  | 'LOOKUP'            // "find invoice A123", "get document by ID"
  | 'GENERAL_QA';       // General question answering

/**
 * Retrieval strategy for sub-tasks
 */
export type SearchStrategy = 
  | 'contextual'        // Contextual retrieval (Anthropic's approach)
  | 'multi-query'       // Multi-query RAG
  | 'recursive'         // Recursive RAG
  | 'adaptive'          // Adaptive RAG
  | 'hybrid';           // Hybrid search (vector + BM25)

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
  dependsOn?: number[]; // Steps this depends on
  metadata?: Record<string, any>;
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

