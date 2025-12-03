/**
 * Parallel Retrieval Service
 * 
 * Orchestrates parallel execution of ACE strategy + primary retrieval strategy
 * for comprehensive context gathering
 */

import { RetrievalResult, ParallelRetrievalResult } from '../types/retrievalStrategies';
import { QuerySpec } from '../types/queryTransformation';
import { TaskPlan } from '../types/taskPlanning';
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

  logger.info('🔄 Starting parallel retrieval:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    primaryStrategy,
    skipACE
  });

  // Prepare ACE retrieval (extract direct question and generate sub-questions)
  // Do this before parallel execution to avoid blocking
  let aceDirectQuestion: { directQuestion: string } | null = null;
  let aceSubQuestions: { subQuestions: string[] } | null = null;

  if (!skipACE) {
    try {
      const { extractDirectQuestion, generateSubQuestions } = await import('./aceStrategyService');
      aceDirectQuestion = await extractDirectQuestion(query);
      aceSubQuestions = await generateSubQuestions(query, aceDirectQuestion.directQuestion);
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
  const { query, primaryStrategy, querySpec, taskPlan, tenantId, docId, maxResults, minScore } = options;

  switch (primaryStrategy) {
    case 'contextual': {
      const { contextualRetrieve } = await import('./contextualRetrievalService');
      const { isRelationshipQuery: isRelationshipQueryForRetrieval } = await import('../utils/queryTypeDetection');
      const isRelationship = querySpec ? isRelationshipQueryForRetrieval(query, querySpec) : false;
      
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
          : minScore
      });
    }

    case 'multi-query': {
      const { multiQueryRetrieve } = await import('./multiQueryRagService');
      return await multiQueryRetrieve(query, {
        query,
        taskPlan,
        numVariations: 3,
        maxResults: Math.max(maxResults || 50, 100),
        tenantId,
        docId,
        minScore
      });
    }

    case 'recursive': {
      if (taskPlan) {
        const { recursiveRetrieve } = await import('./recursiveRagService');
        return await recursiveRetrieve(taskPlan, {
          querySpec,
          taskPlan,
          tenantId,
          docId,
          maxResults: Math.max(maxResults || 50, 100),
          minScore
        });
      } else {
        // Fallback to contextual
        const { contextualRetrieve } = await import('./contextualRetrievalService');
        return await contextualRetrieve({
          query,
          querySpec,
          strategy: 'contextual',
          maxResults: Math.max(maxResults || 50, 100),
          tenantId,
          docId,
          minScore
        });
      }
    }

    case 'hybrid':
    default: {
      // Fallback to contextual
      const { contextualRetrieve } = await import('./contextualRetrievalService');
      return await contextualRetrieve({
        query,
        querySpec,
        taskPlan,
        strategy: 'contextual',
        maxResults: Math.max(maxResults || 50, 100),
        tenantId,
        docId,
        minScore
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
  const { aceRetrieve } = await import('./aceStrategyService');
  const aceResult = await aceRetrieve(
    query,
    directQuestion,
    subQuestions,
    {
      tenantId: options.tenantId,
      docId: options.docId,
      maxResults: Math.max(options.maxResults || 50, 50),
      minScore: options.minScore || 0.5,
      searchType: 'hybrid'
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

