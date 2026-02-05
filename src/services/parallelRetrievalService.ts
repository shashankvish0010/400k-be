/**
 * Parallel Retrieval Service
 * 
 * Orchestrates parallel execution of ACE strategy + primary retrieval strategy
 * for comprehensive context gathering
 */

import { RetrievalResult, ParallelRetrievalResult } from '../types/retrievalStrategies';
import { QuerySpec } from '../types/queryTransformation';
import { TaskPlan } from '../types/taskPlanning';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { extractDirectQuestion, generateSubQuestions, extractDirectQuestionAndSubQuestions, aceRetrieve } from './aceStrategyService';
import { contextualRetrieve } from './contextualRetrievalService';
import { multiQueryRetrieve } from './multiQueryRagService';
import { recursiveRetrieve } from './recursiveRagService';
import { isRelationshipQuery } from '../utils/queryTypeDetection';
import logger from '../utils/logger';

/**
 * Options for parallel retrieval
 */
export interface ParallelRetrievalOptions {
  query: string;
  primaryStrategy: 'contextual' | 'multi-query' | 'recursive' | 'hybrid';
  querySpec?: QuerySpec;
  taskPlan?: TaskPlan;
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  chunksIndex?: string;
  skipACE?: boolean; // Skip ACE for exact match queries
}

/**
 * Execute ACE and primary strategy in parallel
 */
export async function executeParallelRetrieval(
  options: ParallelRetrievalOptions
): Promise<ParallelRetrievalResult> {
  const startTime = Date.now();
  const { query, primaryStrategy, skipACE = false } = options;

  // ✅ SAFETY CHECK: Ensure query is not empty
  if (!query || query.trim().length === 0) {
    logger.error('❌ CRITICAL: query parameter is empty in executeParallelRetrieval!', {
      query: query,
      querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING'
    });
    throw new Error('Query parameter is required for parallel retrieval');
  }

  logger.info('🔄 Starting parallel retrieval:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    primaryStrategy,
    skipACE
  });

  // ✅ OPTIMIZATION: Parallelize ACE preparation to reduce latency
  // Extract direct question and generate sub-questions in parallel when possible
  let aceDirectQuestion: { directQuestion: string } | null = null;
  let aceSubQuestions: { subQuestions: string[] } | null = null;

  if (!skipACE) {
    try {
      // Use combined extraction if feature flag enabled (fastest - single call)
      if (FEATURE_FLAGS.ENABLE_COMBINED_ACE_EXTRACTION) {
        try {
          const combined = await extractDirectQuestionAndSubQuestions(query);
          aceDirectQuestion = { directQuestion: combined.directQuestion };
          aceSubQuestions = { subQuestions: combined.subQuestions };
        } catch (error) {
          logger.warn('⚠️ Combined ACE extraction failed, falling back to parallel calls:', error);
          // ✅ OPTIMIZATION: Fallback to parallel separate calls (faster than sequential)
          try {
            const [directResult, subQuestionsResult] = await Promise.allSettled([
              extractDirectQuestion(query),
              generateSubQuestions(query, query) // Use query directly, refine later if needed
            ]);

            if (directResult.status === 'fulfilled') {
              aceDirectQuestion = directResult.value;
            }

            if (subQuestionsResult.status === 'fulfilled') {
              aceSubQuestions = subQuestionsResult.value;
            } else if (aceDirectQuestion) {
              // If direct question succeeded but sub-questions failed, try again with direct question
              aceSubQuestions = await generateSubQuestions(query, aceDirectQuestion.directQuestion);
            }
          } catch (parallelError) {
            logger.warn('⚠️ Parallel ACE extraction failed, using sequential fallback:', parallelError);
            // Last resort: sequential calls
            aceDirectQuestion = await extractDirectQuestion(query);
            if (aceDirectQuestion) {
              aceSubQuestions = await generateSubQuestions(query, aceDirectQuestion.directQuestion);
            }
          }
        }
      } else {
        // ✅ OPTIMIZATION: Use parallel calls instead of sequential
        try {
          const [directResult, subQuestionsResult] = await Promise.allSettled([
            extractDirectQuestion(query),
            generateSubQuestions(query, query) // Use query directly for parallel execution
          ]);

          if (directResult.status === 'fulfilled') {
            aceDirectQuestion = directResult.value;
          }

          if (subQuestionsResult.status === 'fulfilled') {
            aceSubQuestions = subQuestionsResult.value;
          } else if (aceDirectQuestion) {
            // If sub-questions failed but direct question succeeded, retry with direct question
            aceSubQuestions = await generateSubQuestions(query, aceDirectQuestion.directQuestion);
          }
        } catch (parallelError) {
          logger.warn('⚠️ Parallel ACE extraction failed, using sequential fallback:', parallelError);
          // Fallback: sequential calls
          aceDirectQuestion = await extractDirectQuestion(query);
          if (aceDirectQuestion) {
            aceSubQuestions = await generateSubQuestions(query, aceDirectQuestion.directQuestion);
          }
        }
      }
    } catch (error) {
      logger.warn('⚠️ Failed to prepare ACE strategy, will skip:', error);
    }
  }

  // Execute primary strategy and ACE in parallel
  const [primaryResult, aceResult] = await Promise.allSettled([
    // Primary strategy execution
    executePrimaryStrategy(options),

    // ACE strategy execution (only if not skipped and preparation succeeded)
    (!skipACE && aceDirectQuestion && aceSubQuestions)
      ? executeACEStrategy(query, aceDirectQuestion.directQuestion, aceSubQuestions.subQuestions, options)
      : Promise.resolve(null)
  ]);

  // Process primary result
  let primaryRetrievalResult: RetrievalResult;
  let primarySuccess = false;

  if (primaryResult.status === 'fulfilled') {
    primaryRetrievalResult = primaryResult.value;
    primarySuccess = true;
  } else {
    logger.error('❌ Primary strategy failed:', primaryResult.reason);
    // Return empty result on failure
    primaryRetrievalResult = {
      chunks: [],
      documents: [],
      totalCount: 0,
      searchTime: 0,
      strategy: primaryStrategy as any,
      metadata: {}
    };
  }

  // Process ACE result
  let aceRetrievalResult: RetrievalResult | null = null;
  let aceSuccess = false;

  if (aceResult.status === 'fulfilled' && aceResult.value !== null) {
    aceRetrievalResult = aceResult.value;
    aceSuccess = true;
  } else if (aceResult.status === 'rejected') {
    logger.warn('⚠️ ACE strategy failed, continuing with primary only:', aceResult.reason);
  }

  const executionTime = Date.now() - startTime;

  const result: ParallelRetrievalResult = {
    primaryResult: primaryRetrievalResult,
    aceResult: aceRetrievalResult,
    executionTime,
    strategies: [primaryStrategy, ...(aceRetrievalResult ? ['ace'] : [])],
    success: {
      primary: primarySuccess,
      ace: aceSuccess
    },
    metadata: {
      primaryChunkCount: primaryRetrievalResult.chunks.length,
      aceChunkCount: aceRetrievalResult?.chunks.length || 0,
      primaryDocuments: primaryRetrievalResult.documents.length,
      aceDocuments: aceRetrievalResult?.documents.length || 0
    }
  };

  logger.info('✅ Parallel retrieval complete:', {
    executionTime,
    primaryChunks: result.metadata.primaryChunkCount,
    aceChunks: result.metadata.aceChunkCount,
    primaryDocuments: result.metadata.primaryDocuments,
    aceDocuments: result.metadata.aceDocuments,
    strategies: result.strategies
  });

  return result;
}

/**
 * Execute primary retrieval strategy
 */
async function executePrimaryStrategy(
  options: ParallelRetrievalOptions
): Promise<RetrievalResult> {
  const { query, primaryStrategy, querySpec, taskPlan, tenantId, docId, maxResults, minScore, chunksIndex } = options;

  switch (primaryStrategy) {
    case 'contextual': {
      const isRelationship = querySpec ? isRelationshipQuery(query, querySpec) : false;

      return await contextualRetrieve({
        query,
        querySpec,
        taskPlan,
        strategy: 'contextual',
        maxResults: isRelationship
          ? Math.max(maxResults || 100, 100)
          : (maxResults || 50),
        rerank: true,
        tenantId,
        docId,
        minScore: isRelationship
          ? (minScore || 0.3)
          : minScore,
        chunksIndex
      });
    }

    case 'multi-query': {
      // ✅ FIX: Skip multi-query for queries with many filters to avoid "too_many_nested_clauses"
      // If query already has party + date range + doc types, multi-query variations are redundant
      // and create exponentially more clauses
      const hasParties = querySpec?.parties && querySpec.parties.length > 0;
      const hasDateRange = querySpec?.date_range !== null && querySpec?.date_range !== undefined;
      const hasDocTypes = querySpec?.filters?.doc_types && querySpec.filters.doc_types.length > 0;
      const hasMultipleFilters = [hasParties, hasDateRange, hasDocTypes].filter(Boolean).length >= 2;

      if (hasMultipleFilters) {
        logger.warn('⚠️ Skipping multi-query retrieval due to complex filters (avoiding OpenSearch nested clause limit)', {
          hasParties,
          hasDateRange,
          hasDocTypes,
          filterCount: [hasParties, hasDateRange, hasDocTypes].filter(Boolean).length
        });
        logger.info('🔄 Falling back to contextual retrieval for complex query');

        // Fallback to contextual retrieval (simpler, no query variations)
        return await contextualRetrieve({
          query,
          querySpec,
          taskPlan,
          strategy: 'contextual',
          maxResults: Math.max(maxResults || 50, 100),
          rerank: true,
          tenantId,
          docId,
          minScore,
          chunksIndex
        });
      }

      return await multiQueryRetrieve(query, {
        query,
        taskPlan,
        numVariations: 2,  // ✅ FIX: Reduced from 3 to 2 to avoid OpenSearch nested clause limit
        maxResults: Math.max(maxResults || 50, 100),
        tenantId,
        docId,
        minScore,
        querySpec,  // Pass querySpec for additional context
        chunksIndex
      });
    }

    case 'recursive': {
      if (taskPlan) {
        return await recursiveRetrieve(taskPlan, {
          querySpec,
          taskPlan,
          tenantId,
          docId,
          maxResults: Math.max(maxResults || 50, 100),
          minScore,
          chunksIndex
        });
      } else {
        // Fallback to contextual
        return await contextualRetrieve({
          query,
          querySpec,
          strategy: 'contextual',
          maxResults: Math.max(maxResults || 50, 100),
          tenantId,
          docId,
          minScore,
          chunksIndex
        });
      }
    }

    case 'hybrid':
    default: {
      // Fallback to contextual
      return await contextualRetrieve({
        query,
        querySpec,
        taskPlan,
        strategy: 'contextual',
        maxResults: Math.max(maxResults || 50, 100),
        tenantId,
        docId,
        minScore,
        chunksIndex
      });
    }
  }
}

/**
 * Execute ACE retrieval strategy
 */
async function executeACEStrategy(
  query: string,
  directQuestion: string,
  subQuestions: string[],
  options: ParallelRetrievalOptions
): Promise<RetrievalResult> {
  const aceResult = await aceRetrieve(
    query,
    directQuestion,
    subQuestions,
    {
      tenantId: options.tenantId,
      docId: options.docId,
      maxResults: Math.max(options.maxResults || 50, 50),
      minScore: options.minScore || 0.5,
      searchType: 'hybrid',
      querySpec: options.querySpec,
      chunksIndex: options.chunksIndex
    }
  );

  // Convert AceRetrievalResult to RetrievalResult format
  return {
    chunks: aceResult.chunks,
    documents: aceResult.documents,
    totalCount: aceResult.totalCount,
    searchTime: aceResult.searchTime,
    strategy: 'hybrid' as any, // ACE uses hybrid internally
    metadata: {
      // ACE-specific metadata is stored in AceRetrievalResult, not in RetrievalResult metadata
      // to avoid type conflicts
    }
  };
}

