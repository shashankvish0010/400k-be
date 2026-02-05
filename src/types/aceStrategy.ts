/**
 * ACE Strategy Types
 * 
 * Type definitions for ACE (Analysis, Context Extraction) Strategy
 */

import { QuerySpec } from './queryTransformation';
import { SearchResult } from '../services/searchService';

/**
 * Options for ACE retrieval
 */
export interface AceRetrievalOptions {
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  searchType?: 'vector' | 'text' | 'hybrid';
  querySpec?: QuerySpec;
  chunksIndex?: string;
}

/**
 * Options for ACE search
 */
export interface AceSearchOptions extends AceRetrievalOptions {
  querySpec?: QuerySpec;
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>;
  attachedDocuments?: Array<{ docId: string; docName: string; s3Key: string; uploadedAt: string }>;
}

/**
 * Result of direct question extraction
 */
export interface DirectQuestionResult {
  directQuestion: string;
  removedReferences: string[];
  confidence: number;
}

/**
 * Result of sub-question generation
 */
export interface SubQuestionResult {
  subQuestions: string[];
  questionTypes: Array<'existence-first' | 'retrieval-focused' | 'direct-fact' | 'super-simple'>;
  reasoning: string;
}

/**
 * ACE retrieval result
 */
export interface AceRetrievalResult {
  chunks: SearchResult[];
  documents: Array<{
    doc_id: string;
    doc_name: string;
    chunk_count: number;
    best_score: number;
  }>;
  totalCount: number;
  searchTime: number;
  queriesUsed: string[];
  metadata: {
    directQuestion: string;
    subQuestions: string[];
    retrievalCounts: Record<string, number>; // Query -> chunk count
    exhaustiveRetrieval?: boolean; // Optional flag for exhaustive retrieval
  };
}

