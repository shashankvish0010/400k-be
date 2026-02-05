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
  | 'hybrid-exact'      // Hybrid search with exact match boosting
  | 'exhaustive-exact';  // Exhaustive search with exact match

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
  chunksIndex?: string;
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
    exhaustiveRetrieval?: boolean;
    structuredEntities?: any[];
    chunksIndex?: string;
  };
  // Optional merge metadata when results have been merged/deduplicated
  mergeMetadata?: {
    originalChunkCounts: {
      primary: number;
      ace: number;
    };
    mergedChunkCount: number;
    uniqueDocuments: number;
    duplicatesRemoved: number;
    strategiesUsed: string[];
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
  querySpec?: QuerySpec;
  taskPlan?: TaskPlan;
  numVariations?: number; // Default: 2 (reduced from 3 to avoid OpenSearch nested clause limit)
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  chunksIndex?: string;
}

/**
 * Options for recursive retrieval
 */
export interface RecursiveRetrievalOptions {
  taskPlan: TaskPlan;
  querySpec?: QuerySpec;
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  chunksIndex?: string;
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
  chunksIndex?: string;
}

/**
 * Answer type categories for multi-document analysis
 */
export type AnswerTypeCategory =
  | 'examination_date'
  | 'court_appearance_date'
  | 'reporting_date'
  | 'deadline_date'
  | 'event_date'
  | 'contact_information'
  | 'financial_amount'
  | 'document_reference'
  | 'general_information'
  | 'other';

/**
 * Document diversity analysis result
 */
export interface DocumentDiversityAnalysis {
  doc_id: string;
  doc_name: string;
  answerTypes: AnswerTypeCategory[];
  diversityScore: number;
  relevanceScore: number;
  combinedScore: number;
  chunkCount: number;
  representativeChunks: SearchResult[];
}

/**
 * Parallel retrieval result containing results from multiple strategies
 */
export interface ParallelRetrievalResult {
  primaryResult: RetrievalResult;
  aceResult: RetrievalResult | null;
  executionTime: number;
  strategies: string[];
  success: {
    primary: boolean;
    ace: boolean;
  };
  metadata: {
    primaryChunkCount: number;
    aceChunkCount: number;
    primaryDocuments: number;
    aceDocuments: number;
  };
}

/**
 * Merged retrieval result after combining multiple strategies
 */
export interface MergedRetrievalResult extends RetrievalResult {
  mergeMetadata: {
    originalChunkCounts: {
      primary: number;
      ace: number;
    };
    mergedChunkCount: number;
    uniqueDocuments: number;
    duplicatesRemoved: number;
    strategiesUsed: string[];
  };
}

