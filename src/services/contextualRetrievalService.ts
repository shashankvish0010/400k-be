/**
 * Contextual Retrieval Service
 * 
 * Implements Anthropic's contextual retrieval approach:
 * - Contextual Embeddings: Generate embeddings with query context
 * - Contextual BM25: BM25 with query expansion based on context
 * - Fuses results from both approaches
 */

import { ContextualRetrievalOptions, RetrievalResult } from '../types/retrievalStrategies';
import { SearchResult, searchChunksHybrid, searchChunksByVector, searchChunksByText, searchChunksExhaustive } from './searchService';
import { hasExactMatchPattern, isExactMatchQuery } from '../utils/exactMatchDetection';
import { isRelationshipQuery } from '../utils/queryTypeDetection';
import { callWithRetry } from '../utils/llmClient';
import { EmbeddingResult } from './aiService';
import logger from '../utils/logger';
// ✅ Import utility function
import { isExhaustiveQuery } from '../utils/querySpecUtils';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Perform contextual retrieval
 */
export async function contextualRetrieve(
  options: ContextualRetrievalOptions
): Promise<RetrievalResult> {
  const startTime = Date.now();
  
  // ✅ CRITICAL: Prioritize query_text from querySpec (original English query) over options.query (may be translated)
  // This ensures we always use the original user query for search, not translated versions
  const effectiveQuery = options.querySpec?.query_text || options.query;
  
  // ✅ Safety check: Warn if using translated query instead of original
  if (!options.querySpec?.query_text && options.query) {
    logger.warn('⚠️ querySpec.query_text is missing, using options.query (may be translated)');
  }
  
  logger.info('🔄 Starting contextual retrieval:', {
    providedQuery: options.query.substring(0, 100) + (options.query.length > 100 ? '...' : ''),
    querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
    effectiveQuery: effectiveQuery.substring(0, 100) + (effectiveQuery.length > 100 ? '...' : ''),
    usingOriginal: effectiveQuery === options.querySpec?.query_text,
    strategy: options.strategy,
    maxResults: options.maxResults,
    exactIdentifiers: options.querySpec?.exactIdentifiers,
    parties: options.querySpec?.parties,
    docTypes: options.querySpec?.filters?.doc_types
  });

  try {
    // Check retrieval characteristics
    const characteristics = options.querySpec?.retrievalCharacteristics;
    // ✅ Use utility function instead of inline check
    const requiresExhaustive = isExhaustiveQuery(options.querySpec);
    // ✅ For exhaustive queries, fetch significantly more chunks (at least 2000)
    // For non-exhaustive, use provided maxRetrievalSize or default to 100
    const maxRetrievalSize = requiresExhaustive
      ? Math.max(characteristics?.maxRetrievalSize || 2000, 2000)  // At least 2000 for exhaustive
      : (characteristics?.maxRetrievalSize || options.maxResults || 100);  // Default 100 for normal queries
    const deterministicSort = characteristics?.deterministicSort === true;
    const disableExpansion = characteristics?.disableQueryExpansion === true;
    
    // Check if this is an exact match query - if so, use simple hybrid search instead
    // ✅ Use effectiveQuery (prioritizes original query_text) for exact match detection
    const isExactMatch = isExactMatchQuery(effectiveQuery, options.querySpec) || hasExactMatchPattern(effectiveQuery) || disableExpansion;
    
    if (isExactMatch) {
      logger.info('🎯 Detected exact match query or expansion disabled, using simple hybrid/exhaustive search instead of contextual retrieval');
      
      // ✅ Use effectiveQuery (prioritizes original query_text) for search
      const searchQuery = effectiveQuery;
      
      logger.info('🔍 Using query for exact match search:', {
        providedQuery: options.query.substring(0, 100),
        querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
        finalSearchQuery: searchQuery.substring(0, 100),
        usingOriginal: searchQuery === options.querySpec?.query_text
      });
      
      const service = await getAIService();
      const embeddingMaxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
      const embeddingInitialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '500', 10);
      const searchMaxRetries = parseInt(process.env.OPENSEARCH_MAX_RETRIES || '2', 10);
      const searchInitialDelay = parseInt(process.env.OPENSEARCH_RETRY_INITIAL_DELAY || '2000', 10);
      
      const embedding = await callWithRetry<EmbeddingResult | EmbeddingResult[]>(
        () => service.embed(searchQuery),
        'embedding generation (exact match)',
        {
          maxRetries: embeddingMaxRetries,
          initialDelay: embeddingInitialDelay,
          maxDelay: 5000,
          backoffFactor: 2
        }
      );
      const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
      
      // Use exhaustive search if required, otherwise hybrid
      const searchFunction = requiresExhaustive ? searchChunksExhaustive : searchChunksHybrid;
      
      let results = await callWithRetry(
        () => searchFunction(queryVector, searchQuery, {
          size: maxRetrievalSize,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore || 0.6,
          querySpec: options.querySpec
        }),
        requiresExhaustive ? 'exhaustive search (exact match)' : 'hybrid search (exact match)',
        {
          maxRetries: searchMaxRetries,
          initialDelay: searchInitialDelay,
          maxDelay: 10000,
          backoffFactor: 2
        }
      );
      
      logger.info('📊 Exact match search results:', {
        resultsCount: results.length,
        searchQuery: searchQuery.substring(0, 100),
        sampleChunkIds: results.slice(0, 3).map(r => r.chunk_id).filter(Boolean),
        hasResults: results.length > 0
      });
      
      // ✅ CRITICAL: Log warning if no results found
      if (results.length === 0) {
        logger.warn('⚠️ Exact match search returned 0 chunks!', {
          searchQuery: searchQuery.substring(0, 200),
          querySpec: {
            query_text: options.querySpec?.query_text?.substring(0, 200) || 'MISSING',
            exactIdentifiers: options.querySpec?.exactIdentifiers,
            parties: options.querySpec?.parties,
            docTypes: options.querySpec?.filters?.doc_types,
            intent: options.querySpec?.intent
          },
          searchOptions: {
            tenantId: options.tenantId,
            docId: options.docId,
            minScore: options.minScore || 0.6,
            maxRetrievalSize,
            requiresExhaustive
          }
        });
      }
      
      // Apply deterministic sorting if needed
      if (deterministicSort) {
        results = results.sort((a, b) => {
          const aDate = a.created_at || '';
          const bDate = b.created_at || '';
          if (aDate !== bDate) {
            return aDate.localeCompare(bDate);
          }
          const aId = a.chunk_id || a.doc_id || '';
          const bId = b.chunk_id || b.doc_id || '';
          return aId.localeCompare(bId);
        });
      }
      
      const documents = buildDocumentSummary(results);
      const searchTime = Date.now() - startTime;
      
      logger.info('✅ Simple search complete (exact match):', {
        results: results.length,
        exhaustive: requiresExhaustive,
        searchTime
      });
      
      return {
        chunks: results,
        documents,
        totalCount: results.length,
        searchTime,
        strategy: requiresExhaustive ? 'exhaustive-exact' : 'hybrid-exact',
        metadata: {
          exactMatchDetected: true,
          contextualEmbeddingUsed: false,
          contextualBM25Used: false,
          exhaustiveRetrieval: requiresExhaustive
        }
      };
    }
    
    // ✅ Generate contextual embedding and BM25 query using effectiveQuery (original English query)
    const [contextualEmbedding, contextualBM25Query] = await Promise.all([
      generateContextualEmbedding(effectiveQuery, options.querySpec, options.taskPlan),
      generateContextualBM25Query(effectiveQuery, options.querySpec, options.taskPlan)
    ]);

    // Perform both searches in parallel (with retry logic)
    const searchMaxRetries = parseInt(process.env.OPENSEARCH_MAX_RETRIES || '2', 10);
    const searchInitialDelay = parseInt(process.env.OPENSEARCH_RETRY_INITIAL_DELAY || '2000', 10);
    
    // Use exhaustive search if required
    const useExhaustive = requiresExhaustive;
    
    const [vectorResults, bm25Results] = await Promise.all([
      callWithRetry(
        () =>         useExhaustive
          ? searchChunksExhaustive(contextualEmbedding, effectiveQuery, {
              size: maxRetrievalSize,
              tenantId: options.tenantId,
              docId: options.docId,
              minScore: options.minScore,
              querySpec: options.querySpec
            })
          : searchChunksByVector(contextualEmbedding, {
              size: maxRetrievalSize,
              tenantId: options.tenantId,
              docId: options.docId,
              minScore: options.minScore,
              querySpec: options.querySpec
            }),
        useExhaustive ? 'exhaustive search (contextual)' : 'vector search (contextual)',
        {
          maxRetries: searchMaxRetries,
          initialDelay: searchInitialDelay,
          maxDelay: 10000,
          backoffFactor: 2
        }
      ),
      callWithRetry(
        () => searchChunksByText(contextualBM25Query, {
          size: maxRetrievalSize,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          querySpec: options.querySpec
        }),
        'BM25 search (contextual)',
        {
          maxRetries: searchMaxRetries,
          initialDelay: searchInitialDelay,
          maxDelay: 10000,
          backoffFactor: 2
        }
      )
    ]);

    // Fuse results
    let fusedResults = fuseResults(vectorResults, bm25Results);

    // Apply contextual filters
    const filteredResults = applyContextualFilters(options.querySpec, fusedResults);

    // Apply deterministic sorting if needed
    if (deterministicSort) {
      filteredResults.sort((a, b) => {
        const aDate = a.created_at || '';
        const bDate = b.created_at || '';
        if (aDate !== bDate) {
          return aDate.localeCompare(bDate);
        }
        const aId = a.chunk_id || a.doc_id || '';
        const bId = b.chunk_id || b.doc_id || '';
        return aId.localeCompare(bId);
      });
    }

    // Limit results (only if not exhaustive)
    // For exhaustive retrieval, use maxRetrievalSize from characteristics if available
    const effectiveMaxSize = requiresExhaustive 
      ? (options.querySpec?.retrievalCharacteristics?.maxRetrievalSize || 5000)  // High limit for exhaustive
      : maxRetrievalSize;
    
    const limitedResults = requiresExhaustive
      ? filteredResults.slice(0, effectiveMaxSize) // Still respect maxRetrievalSize but use higher limit
      : filteredResults.slice(0, maxRetrievalSize);
    
    if (requiresExhaustive) {
      logger.info('✅ Exhaustive retrieval enabled for contextual - using high limit:', {
        totalChunks: limitedResults.length,
        maxRetrievalSize: effectiveMaxSize
      });
    }

    // Build document summary
    const documents = buildDocumentSummary(limitedResults);

    const searchTime = Date.now() - startTime;

    logger.info('✅ Contextual retrieval complete:', {
      vectorResults: vectorResults.length,
      bm25Results: bm25Results.length,
      fusedResults: fusedResults.length,
      finalResults: limitedResults.length,
      searchTime
    });

    return {
      chunks: limitedResults,
      documents,
      totalCount: limitedResults.length,
      searchTime,
      strategy: 'contextual',
      metadata: {
        contextualEmbeddingUsed: true,
        contextualBM25Used: true
      }
    };
  } catch (error) {
    logger.error('❌ Contextual retrieval failed:', error);
    throw error;
  }
}

/**
 * Generate contextual embedding with query context
 * Skips context expansion for exact match patterns and relationship queries
 */
async function generateContextualEmbedding(
  query: string,
  querySpec?: any,
  taskPlan?: any
): Promise<number[]> {
  // Declare retry config variables outside try-catch so they're accessible in both
  const embeddingMaxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
  const embeddingInitialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '500', 10);
  
  try {
    const service = await getAIService();
    
    // For exact match queries, use original query without expansion
    if (hasExactMatchPattern(query)) {
      logger.debug('Using original query for embedding (exact match detected)');
      const embedding = await callWithRetry<EmbeddingResult | EmbeddingResult[]>(
        () => service.embed(query),
        'embedding generation (exact match)',
        {
          maxRetries: embeddingMaxRetries,
          initialDelay: embeddingInitialDelay,
          maxDelay: 5000,
          backoffFactor: 2
        }
      );
      return Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
    }
    
    // For relationship queries (multiple parties), use minimal expansion
    const isRelationship = isRelationshipQuery(query, querySpec);
    
    if (isRelationship) {
      logger.debug('Using minimal expansion for relationship query');
      // Just add entity names, no task plan context that might dilute
      const entityNames = querySpec?.parties?.join(' ') || '';
      const minimalQuery = entityNames ? `${query} ${entityNames}` : query;
      const embedding = await callWithRetry<EmbeddingResult | EmbeddingResult[]>(
        () => service.embed(minimalQuery),
        'embedding generation (relationship query)',
        {
          maxRetries: embeddingMaxRetries,
          initialDelay: embeddingInitialDelay,
          maxDelay: 5000,
          backoffFactor: 2
        }
      );
      return Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
    }
    
    // Build context string for other queries
    const contextParts: string[] = [];
    
    if (querySpec) {
      if (querySpec.parties && querySpec.parties.length > 0) {
        contextParts.push(`Parties: ${querySpec.parties.join(', ')}`);
      }
      if (querySpec.topics && querySpec.topics.length > 0) {
        contextParts.push(`Topics: ${querySpec.topics.join(', ')}`);
      }
      if (querySpec.jurisdictions && querySpec.jurisdictions.length > 0) {
        contextParts.push(`Jurisdictions: ${querySpec.jurisdictions.join(', ')}`);
      }
    }
    
    if (taskPlan) {
      contextParts.push(`Task: ${taskPlan.taskType}`);
      if (taskPlan.subTasks && taskPlan.subTasks.length > 0) {
        contextParts.push(`Steps: ${taskPlan.subTasks.map((st: any) => st.description).join('; ')}`);
      }
    }
    
    const context = contextParts.length > 0 ? contextParts.join('. ') : '';
    const contextualQuery = context ? `${query} [Context: ${context}]` : query;
    
    // Generate embedding (reuse variables declared at top of function)
    const embedding = await callWithRetry<EmbeddingResult | EmbeddingResult[]>(
      () => service.embed(contextualQuery),
      'embedding generation (contextual)',
      {
        maxRetries: embeddingMaxRetries,
        initialDelay: embeddingInitialDelay,
        maxDelay: 5000,
        backoffFactor: 2
      }
    );
    return Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
  } catch (error) {
    logger.error('Error generating contextual embedding:', error);
    // Fallback to regular embedding (reuse variables declared at top of function)
    const service = await getAIService();
    
    const embedding = await callWithRetry<EmbeddingResult | EmbeddingResult[]>(
      () => service.embed(query),
      'embedding generation (fallback)',
      {
        maxRetries: embeddingMaxRetries,
        initialDelay: embeddingInitialDelay,
        maxDelay: 5000,
        backoffFactor: 2
      }
    );
    return Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
  }
}

/**
 * Generate contextual BM25 query with expansion
 * Skips expansion for exact match patterns and relationship queries
 */
function generateContextualBM25Query(
  query: string,
  querySpec?: any,
  taskPlan?: any
): string {
  // For exact match queries, return original query without expansion
  if (hasExactMatchPattern(query)) {
    logger.debug('Using original query for BM25 (exact match detected)');
    return query;
  }
  
  // For relationship queries, use minimal expansion (just entity names)
  const isRelationship = isRelationshipQuery(query, querySpec);
  
  if (isRelationship) {
    logger.debug('Using minimal expansion for BM25 (relationship query detected)');
    const queryParts: string[] = [query];
    // Only add entity names, no task plan context
    if (querySpec?.parties && querySpec.parties.length > 0) {
      queryParts.push(...querySpec.parties);
    }
    const uniqueParts = Array.from(new Set(queryParts.map(p => p.toLowerCase())));
    return uniqueParts.join(' ');
  }
  
  const queryParts: string[] = [query];
  
  // Add query spec entities
  if (querySpec) {
    if (querySpec.parties && querySpec.parties.length > 0) {
      queryParts.push(...querySpec.parties);
    }
    if (querySpec.topics && querySpec.topics.length > 0) {
      queryParts.push(...querySpec.topics);
    }
    if (querySpec.case_names && querySpec.case_names.length > 0) {
      queryParts.push(...querySpec.case_names);
    }
  }
  
  // Add task plan context
  if (taskPlan) {
    if (taskPlan.taskType === 'LISTING') {
      queryParts.push('list', 'all', 'items');
    } else if (taskPlan.taskType === 'AGGREGATION') {
      queryParts.push('total', 'sum', 'amount');
    }
  }
  
  // Remove duplicates and join
  const uniqueParts = Array.from(new Set(queryParts.map(p => p.toLowerCase())));
  return uniqueParts.join(' ');
}

/**
 * Fuse results from vector and BM25 searches
 * Uses reciprocal rank fusion (RRF) for better ranking
 */
function fuseResults(
  vectorResults: SearchResult[],
  bm25Results: SearchResult[]
): SearchResult[] {
  const resultMap = new Map<string, SearchResult & { rrfScore: number }>();
  
  // Add vector results with RRF scores
  vectorResults.forEach((result, index) => {
    const key = result.chunk_id || result.doc_id || `${index}`;
    const rrfScore = calculateRRFScore(index + 1);
    
    if (resultMap.has(key)) {
      resultMap.get(key)!.rrfScore += rrfScore;
    } else {
      resultMap.set(key, { ...result, rrfScore });
    }
  });
  
  // Add BM25 results with RRF scores
  bm25Results.forEach((result, index) => {
    const key = result.chunk_id || result.doc_id || `bm25_${index}`;
    const rrfScore = calculateRRFScore(index + 1);
    
    if (resultMap.has(key)) {
      resultMap.get(key)!.rrfScore += rrfScore;
    } else {
      resultMap.set(key, { ...result, rrfScore });
    }
  });
  
  // Sort by RRF score (descending)
  const fused = Array.from(resultMap.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(({ rrfScore, ...result }) => result);
  
  return fused;
}

/**
 * Calculate RRF (Reciprocal Rank Fusion) score
 */
function calculateRRFScore(rank: number, k: number = 60): number {
  return 1 / (k + rank);
}

/**
 * Apply contextual filters from QuerySpec
 */
function applyContextualFilters(
  querySpec: any,
  results: SearchResult[]
): SearchResult[] {
  if (!querySpec) {
    return results;
  }
  
  let filtered = results;
  
  // Filter by parties if specified
  if (querySpec.parties && querySpec.parties.length > 0) {
    filtered = filtered.filter(result => {
      const text = (result.text || '').toLowerCase();
      return querySpec.parties.some((party: string) => 
        text.includes(party.toLowerCase())
      );
    });
  }
  
  // Filter by topics if specified
  if (querySpec.topics && querySpec.topics.length > 0) {
    filtered = filtered.filter(result => {
      const text = (result.text || '').toLowerCase();
      return querySpec.topics.some((topic: string) => 
        text.includes(topic.toLowerCase())
      );
    });
  }
  
  // Filter by jurisdictions if specified
  if (querySpec.jurisdictions && querySpec.jurisdictions.length > 0) {
    filtered = filtered.filter(result => {
      const text = (result.text || '').toLowerCase();
      return querySpec.jurisdictions.some((jurisdiction: string) => 
        text.includes(jurisdiction.toLowerCase())
      );
    });
  }
  
  return filtered;
}

/**
 * Build document summary from results
 */
function buildDocumentSummary(results: SearchResult[]): Array<{
  doc_id: string;
  doc_name: string;
  chunk_count: number;
  best_score: number;
}> {
  const docMap = new Map<string, {
    doc_id: string;
    doc_name: string;
    chunk_count: number;
    best_score: number;
  }>();
  
  for (const result of results) {
    const docId = result.doc_id || 'unknown';
    const docName = result.original_file_name || docId;
    const score = result.score || 0;
    
    if (docMap.has(docId)) {
      const existing = docMap.get(docId)!;
      existing.chunk_count += 1;
      existing.best_score = Math.max(existing.best_score, score);
    } else {
      docMap.set(docId, {
        doc_id: docId,
        doc_name: docName,
        chunk_count: 1,
        best_score: score
      });
    }
  }
  
  return Array.from(docMap.values())
    .sort((a, b) => b.best_score - a.best_score);
}

