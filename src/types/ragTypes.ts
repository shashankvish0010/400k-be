/**
 * RAG Types
 * 
 * Defines types for multi-loop RAG search results and categorization
 */

import { SearchResult } from '../services/searchService';

/**
 * Categorized search results from multi-loop RAG
 */
export interface MultiLoopResults {
  exactMatches: SearchResult[];      // Loop 1: High precision matches (score >= 0.85)
  relatedMatches: SearchResult[];    // Loop 2: Related matches (0.70 <= score < 0.85)
  similarDocuments: SearchResult[];  // Loop 3: Similar documents (0.60 <= score < 0.70)
  totalCount: number;
  metadata?: {
    loop1Count: number;
    loop2Count: number;
    loop3Count: number;
    searchTime?: number;
  };
}

/**
 * Memory context for chat sessions
 */
export interface MemoryContext {
  sessionId: string;
  documents: Array<{
    docId: string;
    docName: string;
    summary: string;
    keyFacts: string[];
    retrievedAt: Date;
    queryContext: string; // Query that retrieved it
    metadata?: Record<string, any>;
  }>;
  conversationSummary: string;
  lastUpdated: Date;
  queryHistory?: Array<{
    query: string;
    response: string;
    timestamp: Date;
    usedRAG: boolean;
    documentIds: string[];
    // Store actual documents/chunks used by LLM
    documentsUsed?: Array<{
      docId: string;
      docName: string;
      chunkIds: string[]; // Chunk IDs actually sent to LLM
      pageNumbers?: number[];
      scores?: number[];
    }>;
    sources?: Array<{ // Store source details for easy retrieval
      doc_id: string;
      original_file_name: string;
      chunk_id: string;
      page_number?: number;
    }>;
  }>;
}

/**
 * Routing decision for query processing
 */
export interface RoutingDecision {
  needsExternalRAG: boolean;
  needsWebSearch: boolean;
  useMemory: boolean;
  confidence: number;
  reasoning: string;
  memoryReferences?: string[]; // Doc IDs from memory
  filterInstructions?: string; // For follow-up queries
}

/**
 * Enhanced search options with loop configuration
 */
export interface LoopSearchOptions {
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  searchType?: 'vector' | 'text' | 'hybrid';
  // Loop-specific options
  exactMatchThreshold?: number;    // Default: 0.85
  relatedMatchThreshold?: number;   // Default: 0.70
  similarMatchThreshold?: number;   // Default: 0.60
  querySpec?: any;
}

