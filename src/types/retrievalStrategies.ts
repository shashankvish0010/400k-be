/**
 * Retrieval Strategy Types
 * 
 * Defines types for different RAG retrieval strategies
 */

import { SearchResult } from '../services/searchService';
import { QuerySpec } from './queryTransformation';
import { TaskPlan } from './taskPlanning';

/**
 * Retrieval strategy types
 */
export type RetrievalStrategy = 
  | 'contextual'        // Contextual retrieval (Anthropic's approach)
  | 'multi-query'       // Multi-query RAG
  | 'recursive'         // Recursive RAG
  | 'adaptive'          // Adaptive RAG
  | 'hybrid'            // Hybrid search (vector + BM25)
  | 'hybrid-exact';      // Hybrid search with exact match boosting

/**
 * Options for contextual retrieval
 */
export interface ContextualRetrievalOptions {
  query: string;
  querySpec?: QuerySpec;
  taskPlan?: TaskPlan;
  strategy: RetrievalStrategy;
  maxResults?: number;
  rerank?: boolean;
  tenantId?: string;
  docId?: string;
  minScore?: number;
}

/**
 * Retrieval result
 */
export interface RetrievalResult {
  chunks: SearchResult[];
  documents: Array<{
    doc_id: string;
    doc_name: string;
    chunk_count: number;
    best_score: number;
  }>;
  totalCount: number;
  searchTime: number;
  strategy: RetrievalStrategy;
  metadata?: {
    contextualEmbeddingUsed?: boolean;
    contextualBM25Used?: boolean;
    queryVariations?: string[];
    subTaskResults?: Array<{
      subTask: string;
      resultCount: number;
    }>;
    exactMatchDetected?: boolean;
  };
}

/**
 * Options for reranking
 */
export interface RerankingOptions {
  query: string;
  results: SearchResult[];
  topK?: number;  // Optional: for backward compatibility
  model?: string;
  returnAll?: boolean;  // Return all reranked chunks (not just topK)
  minScore?: number;  // Minimum reranker score threshold
  maxLimit?: number;  // Maximum chunks to return even if all pass threshold
}

/**
 * Options for multi-query retrieval
 */
export interface MultiQueryOptions {
  query: string;
  taskPlan?: TaskPlan;
  numVariations?: number; // Default: 3-5
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
}

/**
 * Options for recursive retrieval
 */
export interface RecursiveRetrievalOptions {
  taskPlan: TaskPlan;
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
}

/**
 * General retrieval options
 */
export interface RetrievalOptions {
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  searchType?: 'vector' | 'text' | 'hybrid';
  querySpec?: QuerySpec;
}

