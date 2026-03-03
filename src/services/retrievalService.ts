import { QuerySpec } from '../types/queryTransformation';
import { RoutingDecision } from '../types/ragTypes';
import { RetrievalResult } from '../types/retrievalStrategies';
import { RetrievalStrategy } from '../types/taskPlanning';
import { SearchResult } from './searchService';
import { mergeRetrievalResults, MergeOptions } from './contextMergerService';
import {
  filterByQuerySpec,
  ensureDocumentDiversity,
  selectWithDiversity,
  calculateCompositeScore
} from './helpers/retrievalHelpers';
import {
  extractKeywordsFromQuerySpec,
  extractSnippetAroundKeywords,
  buildStructuredContext,
  estimateTokensForChunks,
  estimateTokensForContext
} from './helpers/compressionHelpers';
import { countTokens } from '../utils/contextWindowManager';
import {
  getCachedEmbedding,
  setCachedEmbedding,
  getCachedRetrievalResults,
  setCachedRetrievalResults,
  getCachedRAGContext,
  setCachedRAGContext,
  generateCacheKey
} from './ragCacheService';
import logger from '../utils/logger';
// ✅ Import utilities and constants
import { isExhaustiveQuery, getRLMChunkLimit } from '../utils/querySpecUtils';
import {
  SCORE_THRESHOLDS,
  COMPRESSION_THRESHOLDS,
  COMPRESSION_TIER_THRESHOLDS,
  DOCUMENT_DIVERSITY,
  SAFETY_LIMITS,
  HYBRID_MODEL_CONFIG
} from '../config/retrievalConfig';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { ensureNonEmptyChunks } from './helpers/safetyChecks';
import { executeParallelRetrieval } from './parallelRetrievalService';
import { contextualRetrieve } from './contextualRetrievalService';
import { deduplicateChunks, buildDocumentSummary } from './contextMergerService';
import { logCompressionDecision, logFilteringStage, logQuerySpecCharacteristics } from './helpers/loggingHelpers';
import { classifyQuerySearchMode, logQueryClassification } from '../utils/queryClassification';
import { rerankResults } from './rerankingService';
import { isExactMatchQuery, hasExactMatchPattern } from '../utils/exactMatchDetection';
import { isRelationshipQuery } from '../utils/queryTypeDetection';
// ✅ New RAG pipeline phase services
import {
  applyDocumentFamilyGrouping,
  flattenFamilies,
  reconstructDocumentFamilies
} from './documentFamilyGrouper';
import { enrichWithParentContext } from './parentChunkRetriever';
import { prepareRagContext } from './ragContextPreparationService';

/**
 * Clean RAG Context
 * Standardized output from retrieval layer
 */
export interface CleanRAGContext {
  chunks: SearchResult[];
  documents: Array<{
    doc_id: string;
    doc_name: string;
    chunk_count: number;
    best_score: number;
  }>;
  context: string; // Formatted context string for LLM
  // Phase 3/4 support
  markdownContext?: string;
  chunkIndexMap?: Map<number, string>;
  metadata: {
    totalChunks: number;
    totalDocuments: number;
    estimatedTokens: number;
    compressionApplied: boolean;
    compressionTiers?: string[];
  };
}

/**
 * Retrieval options
 */
export interface RetrievalOptions {
  tenantId?: string;
  docId?: string;
  maxResults?: number;
  minScore?: number;
  searchType?: 'vector' | 'text' | 'hybrid';
  querySpec?: QuerySpec;
  chunksIndex?: string;
  rerank?: boolean;
}

/**
 * Main entry point: Retrieve RAG Context
 * Executes retrieval strategies, applies mandatory merger, and compresses if needed
 */
export async function retrieveRAGContext(
  query: string,
  querySpec: QuerySpec,
  routingDecision: RoutingDecision,
  options: RetrievalOptions
): Promise<CleanRAGContext> {
  const startTime = Date.now();

  // ✅ DEBUG: Log function entry - USE LOGGER TO ENSURE VISIBILITY
  logger.info('🚀 [retrieveRAGContext] Function called with:', {
    query: query.substring(0, 100),
    querySpecIntent: querySpec.intent,
    querySpecParties: querySpec.parties,
    querySpecExactIdentifiers: querySpec.exactIdentifiers,
    hasRetrievalCharacteristics: !!querySpec.retrievalCharacteristics
  });

  // ✅ CRITICAL: Ensure query_text is preserved - use original query as fallback
  if (!querySpec.query_text || querySpec.query_text.trim().length === 0) {
    logger.warn('⚠️ query_text is missing or empty in QuerySpec, using query parameter as fallback');
    querySpec.query_text = query;
  }

  logger.info('🔍 Starting RAG context retrieval:', {
    query: query.substring(0, 100),
    queryText: querySpec.query_text?.substring(0, 100) || 'MISSING',
    intent: querySpec.intent,
    taskType: querySpec.taskType,
    retrievalStrategy: querySpec.retrievalStrategy,
    exactIdentifiers: querySpec.exactIdentifiers,
    parties: querySpec.parties,
    docTypes: querySpec.filters?.doc_types,
    queryTextPreserved: querySpec.query_text === query || querySpec.query_text?.length > 0
  });

  // ✅ Log QuerySpec characteristics using helper
  logQuerySpecCharacteristics(querySpec, {
    query: query.substring(0, 100)
  });

  // ✅ DEBUG: Log entry point
  logger.info('🔍 [retrieveRAGContext] Classification entry point - querySpec present:', {
    querySpecPresent: !!querySpec
  });
  if (querySpec) {
    logger.info('🔍 [retrieveRAGContext] QuerySpec details:', {
      intent: querySpec.intent,
      parties: querySpec.parties,
      exactIdentifiers: querySpec.exactIdentifiers,
      hasRetrievalCharacteristics: !!querySpec.retrievalCharacteristics,
      useDeterministicMode: querySpec.retrievalCharacteristics?.useDeterministicMode
    });
  }

  // ✅ Classify query to determine search mode (deterministic vs semantic)
  const queryClassification = classifyQuerySearchMode(querySpec);

  // ✅ DEBUG: Log classification result
  logger.info('🔍 [retrieveRAGContext] Classification result:', {
    mode: queryClassification.mode,
    reason: queryClassification.reason,
    confidence: queryClassification.confidence
  });

  logQueryClassification(querySpec, queryClassification);

  // ✅ Set deterministic flag on querySpec if classification says deterministic
  // This ensures the flag propagates to downstream services (aiService, searchService)
  if (queryClassification.mode === 'deterministic') {
    // ✅ DEBUG: Log before setting flag
    logger.info('🎯 [retrieveRAGContext] Setting useDeterministicMode flag - classification says deterministic');
    // Preserve existing retrievalCharacteristics if present, or create new one with defaults
    if (!querySpec.retrievalCharacteristics) {
      querySpec.retrievalCharacteristics = {
        requiresExhaustiveRetrieval: false,
        needsStructuredOutput: false,
        deterministicSort: true, // Deterministic mode should use deterministic sort
        disableQueryExpansion: true, // Deterministic mode should disable query expansion
        useDeterministicMode: true
      };
    } else {
      // Preserve existing values, just set the deterministic flag
      querySpec.retrievalCharacteristics.useDeterministicMode = true;
      // Also ensure deterministic sort is enabled for deterministic mode
      if (querySpec.retrievalCharacteristics.deterministicSort === undefined) {
        querySpec.retrievalCharacteristics.deterministicSort = true;
      }
    }
    // ✅ DEBUG: Log after setting flag
    logger.info('🎯 [retrieveRAGContext] Flag set successfully:', {
      useDeterministicMode: querySpec.retrievalCharacteristics?.useDeterministicMode,
      deterministicSort: querySpec.retrievalCharacteristics?.deterministicSort,
      disableQueryExpansion: querySpec.retrievalCharacteristics?.disableQueryExpansion
    });

    logger.info('🎯 Query classified as DETERMINISTIC - setting useDeterministicMode flag:', {
      reason: queryClassification.reason,
      confidence: queryClassification.confidence,
      hasParties: (querySpec.parties?.length || 0) > 0,
      hasExactIdentifiers: (querySpec.exactIdentifiers?.length || 0) > 0
    });
  } else {
    // ✅ DEBUG: Log when NOT setting deterministic mode
    logger.info('🔍 [retrieveRAGContext] Classification says SEMANTIC - not setting deterministic flag');
  }

  try {
    // ✅ Use utility function instead of inline check
    const requiresExhaustive = isExhaustiveQuery(querySpec);
    // ✅ Lift maxResults aggressively for exhaustive requests - fetch 2000+ chunks
    // For non-exhaustive, use provided maxResults or default to 100
    const effectiveMaxResults = requiresExhaustive
      ? Math.max(options.maxResults || 2000, 2000)  // At least 2000 for exhaustive queries
      : (options.maxResults || 100);  // Default 100 for normal queries
    const retrievalOptions: RetrievalOptions = {
      ...options,
      maxResults: effectiveMaxResults
    };

    // Check cache first using query fingerprint for deterministic caching
    // Use fingerprint-based cache key for better reproducibility
    const { generateSearchCacheKey } = await import('../utils/queryFingerprinting');
    const fingerprintCacheKey = generateSearchCacheKey(querySpec, {
      maxResults: effectiveMaxResults,
      minScore: options.minScore || 0.6,
      searchType: options.searchType || 'hybrid',
      docId: options.docId,
      tenantId: options.tenantId
    });

    // Also generate legacy cache key for backward compatibility
    const legacyCacheKey = generateCacheKey('ragcontext', {
      query: query.trim().toLowerCase(),
      intent: querySpec.intent,
      taskType: querySpec.taskType,
      retrievalStrategy: querySpec.retrievalStrategy,
      docId: options.docId,
      maxResults: effectiveMaxResults,
      minScore: options.minScore || 0.6,
      searchType: options.searchType || 'hybrid',
      tenantId: options.tenantId,
      docRefs: querySpec.doc_refs?.sort().join(',') || '',
      parties: querySpec.parties?.sort().join(',') || '',
      topics: querySpec.topics?.sort().join(',') || ''
    });

    // Try fingerprint-based cache first, then fallback to legacy
    const cacheKey = fingerprintCacheKey;

    // Optional caching (can be disabled via DISABLE_RAG_CACHE in ragCacheService)
    const cachedContext = await getCachedRAGContext(cacheKey);
    if (cachedContext) {
      const cacheTime = Date.now() - startTime;
      logger.info('✅ RAG context retrieved from cache:', {
        cacheTime,
        totalChunks: cachedContext.chunks.length,
        totalDocuments: cachedContext.documents.length,
        estimatedTokens: cachedContext.metadata.estimatedTokens
      });
      return cachedContext;
    }

    // Helper to count docs even when RetrievalResult.documents is empty
    const getDocCount = (documents: any[] | undefined, chunks: SearchResult[]) => {
      const docIdsFromDocs = (documents || [])
        .map(d => d?.doc_id)
        .filter(Boolean);
      const docIdsFromChunks = Array.from(
        new Set((chunks || []).map(c => c.doc_id).filter(Boolean))
      );
      return (docIdsFromDocs.length || docIdsFromChunks.length);
    };

    // Step 1: Execute retrieval strategies (with embedding cache)
    const retrievalResults = await executeRetrievalStrategies(query, querySpec, retrievalOptions);

    // Log raw hits before any dedup/merge
    const preMergeChunkTotal = retrievalResults.reduce((sum, r) => sum + r.chunks.length, 0);
    const preMergeDocTotal = retrievalResults.reduce(
      (sum, r) => sum + getDocCount(r.documents, r.chunks),
      0
    );
    const preMergeSummary = {
      totalChunks: preMergeChunkTotal,
      totalDocuments: preMergeDocTotal,
      strategies: retrievalResults.map(r => ({
        strategy: r.strategy,
        chunks: r.chunks.length,
        documents: getDocCount(r.documents, r.chunks)
      }))
    };
    logger.info(`📊 RAG raw hits (pre-merge): ${JSON.stringify(preMergeSummary)}`);

    // Tag chunks from ACE-based strategies with _retrievalSource='ace' BEFORE merge.
    // The reranking service uses this tag to pin-protect entity-specific chunks so
    // they cannot be silently dropped by Jina's generic query scoring.
    // NOTE: ACE retrieval internally uses the 'hybrid' strategy label; the 'hybrid'
    // strategy key in retrievalResults is the ACE output, not a generic hybrid search.
    const ACE_STRATEGIES: string[] = ['hybrid'];
    for (const result of retrievalResults) {
      if (ACE_STRATEGIES.includes(result.strategy as string)) {
        result.chunks = result.chunks.map(chunk => ({
          ...chunk,
          metadata: {
            ...(chunk.metadata || {}),
            _retrievalSource: 'ace'
          }
        }));
      }
    }

    // ── Party Propagation ─────────────────────────────────────────────────────
    // The top-level querySpec produced by unified analysis often has hasParties:false
    // because party names are extracted during ACE sub-question processing — not at
    // the initial classification call. Without this, the Jina query enrichment in
    // rerankingService always sees an empty parties list and sends the raw (potentially
    // misspelled) user query to Jina, causing relevant entity chunks to score low.
    //
    // Fix: collect all unique parties that OpenSearch filter clauses resolved to
    // (stored in each RetrievalResult's querySpec when available), then merge them
    // back onto the parent querySpec so rerankResults can use them.
    const aceParties: string[] = [];
    for (const result of retrievalResults) {
      // ACE sub-question results carry a querySpec with resolved parties
      const subParties = (result as any).querySpec?.parties as string[] | undefined;
      if (Array.isArray(subParties)) {
        for (const p of subParties) {
          if (p && !aceParties.includes(p)) aceParties.push(p);
        }
      }
    }
    // Additionally, extract parties mentioned directly in chunk metadata fields
    // (e.g. the `parties` field indexed by OpenSearch) for entity-tagged chunks
    const partiesFromChunks = new Set<string>();
    for (const result of retrievalResults) {
      if (result.strategy === 'hybrid') {
        for (const chunk of result.chunks.slice(0, 50)) {
          // The OpenSearch `parties` field may be a comma-separated string or array
          const rawParties = (chunk as any).parties;
          if (typeof rawParties === 'string' && rawParties.length > 0) {
            rawParties.split(',').map((p: string) => p.trim()).filter(Boolean).forEach((p: string) => partiesFromChunks.add(p));
          } else if (Array.isArray(rawParties)) {
            rawParties.filter(Boolean).forEach((p: string) => partiesFromChunks.add(p));
          }
        }
      }
    }
    const allDiscoveredParties = [
      ...aceParties,
      ...Array.from(partiesFromChunks)
    ].filter((v, i, a) => v && a.indexOf(v) === i); // unique, truthy

    if (allDiscoveredParties.length > 0) {
      // Merge parties into the parent querySpec — deduplicated union with any existing parties
      const existingParties: string[] = querySpec.parties || [];
      const mergedParties = [...new Set([...existingParties, ...allDiscoveredParties])];
      (querySpec as any).parties = mergedParties;
      (querySpec as any).hasParties = mergedParties.length > 0;
      logger.info('🔗 Propagated parties from ACE sub-questions to parent querySpec:', {
        aceDiscovered: aceParties,
        chunksDiscovered: Array.from(partiesFromChunks).slice(0, 10),
        mergedParties,
        intent: querySpec.intent
      });
    }
    // ──────────────────────────────────────────────────────────────────────────

    // Log merge input summary for clarity
    logger.info('📊 RAG merge input:', {
      totalChunksBefore: preMergeChunkTotal,
      strategies: retrievalResults.map(r => r.strategy)
    });

    // Step 2: MANDATORY merger (even for single strategy)
    const mergedResult = await applyMandatoryMerger(retrievalResults, { deduplicationKey: '_id' });

    // 🔍 ACCURARY FIX: Propagate exhaustive flag from ACE result back to parent querySpec
    // If ACE detected a listing/exhaustive intent, we must honor it for the grouper bypass below.
    const aceResult = mergedResult.mergeMetadata?.strategiesUsed?.includes('ace')
      ? retrievalResults.find(r => r.strategy === 'hybrid') // ACE uses 'hybrid' as strategy label
      : null;

    if (aceResult?.metadata?.exhaustiveRetrieval && !isExhaustiveQuery(querySpec)) {
      logger.info('🔄 Promoting query to EXHAUSTIVE based on ACE discovery:', {
        originalIntent: querySpec.intent,
        isExhaustive: true
      });
      // Update querySpec to trigger grouper bypass
      if (querySpec.retrievalCharacteristics) {
        querySpec.retrievalCharacteristics.requiresExhaustiveRetrieval = true;
      } else {
        querySpec.retrievalCharacteristics = {
          requiresExhaustiveRetrieval: true,
          needsStructuredOutput: false,
          deterministicSort: false,
          disableQueryExpansion: false
        };
      }
    }

    const mergedSummary = {
      chunks: mergedResult.chunks.length,
      documents: getDocCount(mergedResult.documents, mergedResult.chunks),
      duplicatesRemoved: mergedResult.mergeMetadata?.duplicatesRemoved,
      strategiesUsed: mergedResult.mergeMetadata?.strategiesUsed,
      originalChunkCounts: mergedResult.mergeMetadata?.originalChunkCounts
    };
    logger.info(`📊 RAG merged (post-merge, pre-compression): ${JSON.stringify(mergedSummary)}`);

    // ── Phase 1: Document Family Grouping (NEW) ──────────────────────────────
    // Group chunks by doc_id (or S3 URL), compute cumulative scores, and reconstruct
    // whole document context. This eliminates the "lost in the middle" problem.
    // ACE-tagged document families receive a score bonus.
    if (FEATURE_FLAGS.ENABLE_DOC_FAMILY_GROUPING) {
      const isExhaustive = isExhaustiveQuery(querySpec);

      // Perform grouping
      const groupingResult = applyDocumentFamilyGrouping(mergedResult.chunks, querySpec);

      // If exhaustive, we bypass the Top-N filtering to keep ALL families discovered,
      // but we still want them grouped and reconstructed for the RLM.
      // If not exhaustive, we only keep the top-N families.
      const familiesToKeep = isExhaustive ? groupingResult.allFamilies : groupingResult.topFamilies;

      // ── Phase 6: Document Context Reconstruction (NEW) ─────────────────────
      // If enabled, we merge chunks within kept families into whole document representatives.
      // This provides the "Complete Picture" for analysis.
      if (FEATURE_FLAGS.ENABLE_DOC_RECONSTRUCTION) {
        mergedResult.chunks = reconstructDocumentFamilies(familiesToKeep);
        logger.info(`🏗️ Document Reconstruction applied: ${mergedResult.chunks.length} whole documents created from ${isExhaustive ? mergedResult.chunks.length : groupingResult.keptChunkCount} chunks. Exhaustive: ${isExhaustive}`);
      } else if (!isExhaustive) {
        // Only flatten if not exhaustive AND not reconstructing (legacy behavior)
        mergedResult.chunks = flattenFamilies(familiesToKeep);
      }
    }
    // ── End Phase 1 ────────────────────────────────────────────────────────────


    // Step 2.5: Semantic Reranking
    const isExactMatch = isExactMatchQuery(query, querySpec) || hasExactMatchPattern(query);
    if (mergedResult.chunks.length > 0 && !isExactMatch && options.rerank !== false) {
      const rerankingStart = Date.now();
      const isRelationship = isRelationshipQuery(query, querySpec);

      // Jina v3 cross-encoder returns relatively conservative scores. A score like 0.1 or 0.2 can still be very relevant.
      // We significantly lower the threshold from 0.6 to 0.05 to ensure we don't drop relevant Jina chunks.
      // Note: We deliberately ignore options.minScore here because that score is tuned for OpenSearch/Embeddings, not Jina.
      const baseRerankerMinScore = 0.05;
      const rerankerMinScore = isRelationship
        ? Math.min(baseRerankerMinScore, 0.01)
        : baseRerankerMinScore;

      // Compute the intent-aware minimum chunk count (hard floor).
      // getRLMChunkLimit returns the floor for this query's intent (e.g. 100 for
      // SPECIFIC_CASE_LOOKUP, 50 for GENERAL_QA). This floor can NEVER be undercut
      // by options.maxResults, preventing callers from silently starving entity
      // lookups of context and causing false "not found" responses.
      const isExhaustive = isExhaustiveQuery(querySpec);
      const intentFloor = getRLMChunkLimit(querySpec, isExhaustive);

      // If the caller provided maxResults, respect it only when it is ABOVE the
      // intent floor. Below the floor we always use the floor.
      const maxDynamicLimit = options.maxResults
        ? Math.max(intentFloor, Math.min(options.maxResults, isExhaustive ? 500 : intentFloor * 3))
        : intentFloor;

      let rerankedChunks = await rerankResults(
        query,
        mergedResult.chunks,
        {
          returnAll: true,
          minScore: rerankerMinScore,
          maxLimit: maxDynamicLimit,
          querySpec
        }
      );

      const minChunksThreshold = isRelationship ? 10 : 5;
      if (rerankedChunks.length < minChunksThreshold && mergedResult.chunks.length > 0) {
        logger.warn('⚠️ Too few chunks passed reranker threshold, using fallback', {
          qualifiedChunks: rerankedChunks.length,
          minRequired: minChunksThreshold,
          totalRetrieved: mergedResult.chunks.length,
          isRelationshipQuery: isRelationship
        });

        const chunksNotIncluded = mergedResult.chunks
          .filter(c => !rerankedChunks.some(fc => fc.chunk_id === c.chunk_id));
        const chunksToAdd = chunksNotIncluded.slice(0, Math.max(minChunksThreshold, maxDynamicLimit - rerankedChunks.length));
        rerankedChunks = [...rerankedChunks, ...chunksToAdd];

        logger.info('🔄 Fallback applied:', {
          originalQualified: rerankedChunks.length - chunksToAdd.length,
          fallbackAdded: chunksToAdd.length,
          finalCount: rerankedChunks.length
        });
      }

      logger.info('✅ Reranking complete:', {
        latency: Date.now() - rerankingStart,
        results: rerankedChunks.length,
        isRelationshipQuery: isRelationship
      });

      mergedResult.chunks = rerankedChunks;

      // ── Phase 2: Small-to-Big Retrieval (NEW, optional) ────────────────────
      // For each surviving reranked chunk, fetch surrounding sibling chunks from
      // OpenSearch to provide richer parent context. Controlled by feature flag
      // (default OFF — opt-in). Uses page_start/page_end for window boundary.
      if (FEATURE_FLAGS.ENABLE_SMALL_TO_BIG_RETRIEVAL) {
        try {
          mergedResult.chunks = await enrichWithParentContext(mergedResult.chunks, { windowSize: 1 });
        } catch (error) {
          logger.warn('⚠️ Small-to-Big enrichment failed, continuing with reranked chunks:', error);
        }
      }
      // ── End Phase 2 ──────────────────────────────────────────────────────────
    } else if (isExactMatch) {
      logger.info('⏭️ Skipping reranking for exact match query to preserve exact matches');
    }

    // Step 3: Large context compression (if needed)
    // ⚠️ SKIP compression for exhaustive retrieval to ensure 100% context is preserved
    const estimatedTokens = estimateTokensForChunks(mergedResult.chunks);

    // ✅ Use helper function for compression decision
    const compressionDecision = shouldCompressContext(
      mergedResult.chunks,
      querySpec,
      estimatedTokens
    );

    // ✅ Use logging helper for consistent format
    logCompressionDecision(
      requiresExhaustive,
      compressionDecision.shouldCompress,
      mergedResult.chunks.length,
      estimatedTokens,
      compressionDecision.threshold,
      {
        retrievalCharacteristics: querySpec.retrievalCharacteristics
      }
    );

    // ✅ CRITICAL: Never compress if exhaustive is required
    if (requiresExhaustive && compressionDecision.shouldCompress) {
      logger.warn('⚠️ Compression was requested but exhaustive retrieval is enabled - FORCING compression OFF:', {
        requiresExhaustive,
        wouldCompress: compressionDecision.shouldCompress,
        chunkCount: mergedResult.chunks.length,
        estimatedTokens
      });
    }

    let finalChunks = mergedResult.chunks;
    let compressionTiers: string[] = [];

    // ✅ Hybrid architecture: Skip compression when using Gemini for master-slave (trust 1M context window)
    // Check hybrid config flag, not global AI_TYPE, since we may be using OpenAI for Layer 1-2 and Gemini for Layer 3
    const shouldSkipCompressionForGemini = HYBRID_MODEL_CONFIG.DISABLE_COMPRESSION_FOR_GEMINI_MASTERSLAVE &&
      HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE;

    // ✅ OPTIMIZATION: Skip compression for small contexts (<100k tokens) to save time
    // Small contexts don't need compression and it adds unnecessary latency
    const SMALL_CONTEXT_THRESHOLD = 100000; // 100k tokens
    const isSmallContext = estimatedTokens < SMALL_CONTEXT_THRESHOLD;

    // ✅ CRITICAL: Only compress if exhaustive is NOT required AND not using Gemini master-slave AND not small context
    if (compressionDecision.shouldCompress && !requiresExhaustive && !shouldSkipCompressionForGemini && !isSmallContext) {
      logger.info('📦 Large context detected, applying 5-tier compression:', {
        chunkCount: mergedResult.chunks.length,
        estimatedTokens,
        threshold: compressionDecision.threshold
      });

      const compressionResult = await compressLargeContext(
        mergedResult.chunks,
        query,
        querySpec
      );

      finalChunks = compressionResult.chunks;
      compressionTiers = compressionResult.tiers;

      logger.info('✅ Compression complete:', {
        beforeChunks: mergedResult.chunks.length,
        afterChunks: finalChunks.length,
        beforeTokens: estimatedTokens,
        afterTokens: estimateTokensForChunks(finalChunks),
        tiers: compressionTiers
      });

      // ✅ Use safety check helper instead of inline logic
      finalChunks = ensureNonEmptyChunks(
        finalChunks,
        mergedResult.chunks,
        'compression',
        SAFETY_LIMITS.MAX_FALLBACK_CHUNKS
      );

      // Update compression tiers if fallback was used
      if (finalChunks.length === mergedResult.chunks.length && compressionTiers.length > 0) {
        compressionTiers = ['compression-failed-fallback'];
      }
    } else if (requiresExhaustive) {
      logger.info('✅ Exhaustive retrieval enabled - skipping compression to preserve 100% context:', {
        chunkCount: mergedResult.chunks.length,
        estimatedTokens,
        message: 'All retrieved chunks will be sent to LLM (subject to model context window limits)'
      });
    } else if (shouldSkipCompressionForGemini) {
      logger.info('✅ Skipping compression for Gemini master-slave (1M context window, hybrid mode enabled):', {
        chunkCount: mergedResult.chunks.length,
        estimatedTokens,
        hybridModeEnabled: HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE,
        message: 'All retrieved chunks will be sent to Gemini master-slave (1M context window supports large contexts)'
      });
      compressionTiers = ['compression-skipped-gemini'];
    } else if (isSmallContext) {
      logger.info('✅ Small context detected - skipping compression for performance:', {
        chunkCount: mergedResult.chunks.length,
        estimatedTokens,
        threshold: SMALL_CONTEXT_THRESHOLD,
        message: 'Context is small enough to process without compression'
      });
      compressionTiers = ['compression-skipped-small-context'];
    }

    // ✅ Step 4: Build clean RAG context based on new pipeline (Phase 3/4)
    // We use prepareRagContext to get both standard text snippets AND the structured
    // Markdown context used by CRAG (Phase 4) and the Root model (Phase 5).
    const preparedContext = await prepareRagContext(
      finalChunks,
      querySpec.query_text || query,
      querySpec
    );

    const cleanContext: CleanRAGContext = {
      chunks: finalChunks,
      documents: mergedResult.documents,
      context: preparedContext.textSnippets.map(s => s.text).join('\n\n---\n\n'),
      markdownContext: preparedContext.markdownContext,
      chunkIndexMap: preparedContext.chunkIndexMap,
      metadata: {
        totalChunks: finalChunks.length,
        totalDocuments: mergedResult.documents.length,
        estimatedTokens: preparedContext.totalTokens || 0,
        compressionApplied: compressionDecision.shouldCompress,
        compressionTiers
      }
    };
    logger.info('📊 RAG final (post-compression):', {
      chunks: cleanContext.chunks.length,
      documents: getDocCount(cleanContext.documents, cleanContext.chunks),
      compressionApplied: compressionDecision.shouldCompress,
      compressionTiers
    });

    // Cache the result
    await setCachedRAGContext(cacheKey, cleanContext);

    const retrievalTime = Date.now() - startTime;
    logger.info('✅ RAG context retrieval complete:', {
      retrievalTime,
      totalChunks: cleanContext.chunks.length,
      totalDocuments: cleanContext.documents.length,
      estimatedTokens: cleanContext.metadata.estimatedTokens,
      cached: false,
      hasChunks: cleanContext.chunks.length > 0,
      sampleChunkIds: cleanContext.chunks.slice(0, 3).map(c => c.chunk_id).filter(Boolean),
      sampleDocIds: cleanContext.documents.slice(0, 3).map(d => d.doc_id).filter(Boolean)
    });

    // CRITICAL: Warn if no chunks retrieved
    if (cleanContext.chunks.length === 0) {
      logger.error('❌ CRITICAL: No chunks retrieved from RAG context retrieval!', {
        query: query.substring(0, 100),
        querySpec: {
          intent: querySpec.intent,
          parties: querySpec.parties,
          exactIdentifiers: querySpec.exactIdentifiers,
          docTypes: querySpec.filters?.doc_types
        },
        retrievalStrategy: querySpec.retrievalStrategy,
        taskType: querySpec.taskType
      });
    }

    return cleanContext;
  } catch (error) {
    logger.error('❌ RAG context retrieval failed:', error);
    throw error;
  }
}

/**
 * Execute retrieval strategies based on task plan
 * Uses caching for embeddings and retrieval results
 */
async function executeRetrievalStrategies(
  query: string,
  querySpec: QuerySpec,
  options: RetrievalOptions
): Promise<RetrievalResult[]> {
  const retrievalStrategy = querySpec.retrievalStrategy;
  const taskType = querySpec.taskType;

  logger.info('🎯 Executing retrieval strategies:', {
    strategy: retrievalStrategy,
    taskType
  });

  // Check cache for retrieval results
  const retrievalCacheKey = generateCacheKey('retrieval', {
    query: query.trim().toLowerCase(), // Normalize query
    intent: querySpec.intent,
    taskType,
    retrievalStrategy,
    docId: options.docId,
    maxResults: options.maxResults || 50,
    minScore: options.minScore || 0.6,
    searchType: options.searchType || 'hybrid',
    tenantId: options.tenantId,
    // Include doc_refs for accurate caching
    docRefs: querySpec.doc_refs?.sort().join(',') || '',
    parties: querySpec.parties?.sort().join(',') || '',
    topics: querySpec.topics?.sort().join(',') || ''
  });

  const cachedRetrieval = await getCachedRetrievalResults(retrievalCacheKey);
  if (cachedRetrieval) {
    logger.info('✅ Retrieval results from cache:', {
      chunkCount: cachedRetrieval.chunks.length,
      documentCount: cachedRetrieval.documents.length
    });
    // Return as RetrievalResult format
    return [{
      chunks: cachedRetrieval.chunks,
      documents: cachedRetrieval.documents,
      totalCount: cachedRetrieval.chunks.length,
      searchTime: 0, // Cache hit, no search time
      strategy: (retrievalStrategy || 'contextual') as any,
      metadata: {} // Metadata doesn't support 'cached' property
    }];
  }

  const results: RetrievalResult[] = [];

  try {
    // Import task plan if available (for recursive strategy)
    let taskPlan: any = null;
    if (querySpec.activeTask) {
      taskPlan = querySpec.activeTask;
    }

    // Determine primary strategy
    // Check if recursive strategy is needed based on taskPlan, not taskType
    const needsRecursive = taskPlan && taskPlan.subTasks && taskPlan.subTasks.length > 1;
    const primaryStrategy = retrievalStrategy === RetrievalStrategy.ACE_COMPLEX
      ? 'ace'
      : retrievalStrategy === RetrievalStrategy.PRIMARY_MULTI_QUERY
        ? (needsRecursive ? 'recursive' : 'multi-query')
        : 'contextual';

    // Execute parallel retrieval (primary + ACE if applicable)
    if (retrievalStrategy === RetrievalStrategy.PRIMARY_MULTI_QUERY ||
      retrievalStrategy === RetrievalStrategy.ACE_COMPLEX) {

      // ✅ SAFETY CHECK: Ensure query is not empty
      if (!query || query.trim().length === 0) {
        logger.error('❌ CRITICAL: query parameter is empty before parallel retrieval!', {
          query: query,
          querySpecQueryText: querySpec.query_text?.substring(0, 100) || 'MISSING'
        });
        // Fallback to querySpec.query_text if available, but warn
        if (querySpec.query_text && querySpec.query_text.trim().length > 0) {
          logger.warn('⚠️ Using querySpec.query_text as fallback (may be Korean):', querySpec.query_text.substring(0, 100));
          query = querySpec.query_text;
        } else {
          throw new Error('Query parameter is required for parallel retrieval');
        }
      }

      const parallelResult = await executeParallelRetrieval({
        query,
        primaryStrategy: primaryStrategy as any,
        querySpec,
        taskPlan,
        tenantId: options.tenantId,
        docId: options.docId,
        maxResults: options.maxResults || 100,
        minScore: options.minScore || 0.6,
        chunksIndex: options.chunksIndex,
        skipACE: false // Always run ACE alongside primary
      });

      results.push(parallelResult.primaryResult);
      if (parallelResult.aceResult) {
        results.push(parallelResult.aceResult);
      }
    } else {
      // Simple hybrid search
      const result = await contextualRetrieve({
        query,
        querySpec,
        taskPlan,
        strategy: 'contextual',
        maxResults: options.maxResults || 50,
        rerank: false, // Reranking will be handled in response generation
        tenantId: options.tenantId,
        docId: options.docId,
        minScore: options.minScore || 0.6,
        chunksIndex: options.chunksIndex
      });

      results.push(result);
    }

    // Log detailed retrieval results
    const totalChunks = results.reduce((sum, r) => sum + r.chunks.length, 0);
    logger.info('📊 Retrieval results summary:', {
      strategyCount: results.length,
      totalChunks,
      totalDocuments: results.reduce((sum, r) => sum + r.documents.length, 0),
      strategies: results.map(r => ({
        strategy: r.strategy,
        chunks: r.chunks.length,
        documents: r.documents.length,
        searchTime: r.searchTime,
        sampleChunkIds: r.chunks.slice(0, 3).map(c => c.chunk_id).filter(Boolean)
      })),
      sampleChunkIds: results[0]?.chunks.slice(0, 5).map(c => c.chunk_id).filter(Boolean),
      query: query.substring(0, 100),
      querySpecQueryText: querySpec.query_text?.substring(0, 100) || 'MISSING'
    });

    if (totalChunks === 0) {
      logger.error('❌ CRITICAL: All retrieval strategies returned 0 chunks!', {
        query: query.substring(0, 200),
        querySpec: {
          query_text: querySpec.query_text?.substring(0, 200) || 'MISSING',
          intent: querySpec.intent,
          exactIdentifiers: querySpec.exactIdentifiers,
          parties: querySpec.parties,
          docTypes: querySpec.filters?.doc_types,
          retrievalStrategy: querySpec.retrievalStrategy
        },
        strategiesExecuted: results.map(r => r.strategy),
        tenantId: options.tenantId,
        docId: options.docId
      });
    }

    // Cache the retrieval results
    if (results.length > 0 && results[0].chunks.length > 0) {
      await setCachedRetrievalResults(retrievalCacheKey, {
        chunks: results[0].chunks,
        documents: results[0].documents
      });
    } else {
      logger.warn('⚠️ No chunks retrieved from any strategy:', {
        resultsCount: results.length,
        firstResultChunks: results[0]?.chunks.length || 0
      });
    }
  } catch (error) {
    logger.error('❌ Retrieval strategy execution failed:', error);
    // Return empty result on failure
    results.push({
      chunks: [],
      documents: [],
      totalCount: 0,
      searchTime: 0,
      strategy: 'contextual' as any,
      metadata: {}
    });
  }

  return results;
}

/**
 * Apply mandatory merger to all retrieval results
 * Always merges, even for single strategy
 */
async function applyMandatoryMerger(
  results: RetrievalResult[],
  options: MergeOptions = {}
): Promise<RetrievalResult> {
  // If single result, still apply merger for consistency
  if (results.length === 1) {
    const before = results[0].chunks.length;
    logger.info('🔄 Applying mandatory merger to single result', { before });
    // Deduplicate by chunk_id (not doc_id) to preserve all chunks per document
    const { uniqueChunks, duplicatesRemoved } = deduplicateChunks(results[0].chunks, 'chunk_id');
    const documents = buildDocumentSummary(uniqueChunks);
    logger.info('✅ Single-result merge complete:', {
      chunksBefore: before,
      chunksAfter: uniqueChunks.length,
      duplicatesRemoved,
      uniqueDocuments: documents.length
    });

    return {
      ...results[0],
      chunks: uniqueChunks,
      documents,
      totalCount: uniqueChunks.length,
      mergeMetadata: {
        originalChunkCounts: { primary: before, ace: 0 },
        mergedChunkCount: uniqueChunks.length,
        uniqueDocuments: documents.length,
        duplicatesRemoved,
        strategiesUsed: [results[0].strategy || 'single']
      }
    };
  }

  // Multiple results - use full merger
  return mergeRetrievalResults(results, {
    ...options,
    deduplicationKey: 'doc_id' // Document-level deduplication by default
  });
}

/**
 * Determine if context should be compressed
 * 
 * @param chunks - Chunks to evaluate
 * @param querySpec - QuerySpec to check for exhaustive flag
 * @param estimatedTokens - Estimated token count
 * @returns Compression decision with threshold
 */
function shouldCompressContext(
  chunks: SearchResult[],
  querySpec: QuerySpec,
  estimatedTokens: number
): { shouldCompress: boolean; threshold: typeof COMPRESSION_THRESHOLDS.EXHAUSTIVE | typeof COMPRESSION_THRESHOLDS.NORMAL } {
  const requiresExhaustive = isExhaustiveQuery(querySpec);

  // ✅ Use constants from config instead of magic numbers
  const compressionThreshold = requiresExhaustive
    ? COMPRESSION_THRESHOLDS.EXHAUSTIVE
    : COMPRESSION_THRESHOLDS.NORMAL;

  // Never compress if exhaustive is required
  const shouldCompress = !requiresExhaustive &&
    (chunks.length > compressionThreshold.chunks || estimatedTokens > compressionThreshold.tokens);

  return { shouldCompress, threshold: compressionThreshold };
}

/**
 * 5-Tier Compression Pipeline
 * Reduces large contexts (500k+ tokens) to manageable size (25k tokens)
 */
async function compressLargeContext(
  chunks: SearchResult[],
  query: string,
  querySpec: QuerySpec
): Promise<{ chunks: SearchResult[]; tiers: string[] }> {
  let tiers: string[] = [];
  let currentChunks = [...chunks];
  let currentTokens = estimateTokensForChunks(currentChunks);

  logger.info('📦 Starting 5-tier compression:', {
    initialChunks: currentChunks.length,
    initialTokens: currentTokens
  });

  // ✅ Use constants from config instead of magic numbers
  // Tier 1: Pre-Filtering (500k → 200k tokens)
  if (currentTokens > COMPRESSION_TIER_THRESHOLDS.TIER_1) {
    currentChunks = applyAdaptiveFiltering(currentChunks, querySpec);
    currentTokens = estimateTokensForChunks(currentChunks);
    tiers.push('pre-filtering');
    logger.info('✅ Tier 1 (Pre-Filtering) complete:', {
      chunks: currentChunks.length,
      tokens: currentTokens
    });
  }

  // Tier 2: Document Compression (200k → 100k tokens)
  if (currentTokens > COMPRESSION_TIER_THRESHOLDS.TIER_2) {
    currentChunks = compressDocumentsHeuristic(currentChunks);
    currentTokens = estimateTokensForChunks(currentChunks);
    tiers.push('document-compression');
    logger.info('✅ Tier 2 (Document Compression) complete:', {
      chunks: currentChunks.length,
      tokens: currentTokens
    });
  }

  // Tier 3: Smart Selection (100k → 50k tokens)
  if (currentTokens > COMPRESSION_TIER_THRESHOLDS.TIER_3) {
    currentChunks = selectChunksIntelligent(currentChunks, querySpec);
    currentTokens = estimateTokensForChunks(currentChunks);
    tiers.push('smart-selection');
    logger.info('✅ Tier 3 (Smart Selection) complete:', {
      chunks: currentChunks.length,
      tokens: currentTokens
    });
  }

  // Tier 4: Snippet Extraction (50k → 30k tokens)
  // ⚠️ SKIP for structured queries - they need full text for extraction
  const needsStructuredOutput = querySpec.retrievalCharacteristics?.needsStructuredOutput;
  if (currentTokens > COMPRESSION_TIER_THRESHOLDS.TIER_4 && !needsStructuredOutput) {
    currentChunks = extractSnippetsOptimized(currentChunks, querySpec);
    currentTokens = estimateTokensForChunks(currentChunks);
    tiers.push('snippet-extraction');
    logger.info('✅ Tier 4 (Snippet Extraction) complete:', {
      chunks: currentChunks.length,
      tokens: currentTokens
    });
  } else if (currentTokens > COMPRESSION_TIER_THRESHOLDS.TIER_4 && needsStructuredOutput) {
    logger.info('⚠️ Skipping Tier 4 snippet extraction for structured query - preserving full chunk text for extraction');
    // Skip snippet extraction, go directly to Tier 5 to preserve full text
  }

  // Tier 5: Final Assembly (30k → 25k tokens)
  if (currentTokens > COMPRESSION_TIER_THRESHOLDS.TIER_5) {
    currentChunks = truncateByTokensFinal(currentChunks, COMPRESSION_TIER_THRESHOLDS.TIER_5, countTokens);
    tiers.push('final-assembly');
    logger.info('✅ Tier 5 (Final Assembly) complete:', {
      chunks: currentChunks.length,
      tokens: estimateTokensForChunks(currentChunks)
    });
  }

  // ✅ Use safety check helper instead of inline logic
  const safeChunks = ensureNonEmptyChunks(
    currentChunks,
    chunks,
    'compression pipeline',
    SAFETY_LIMITS.MIN_FALLBACK_CHUNKS
  );

  // Update tiers if fallback was used
  if (safeChunks.length === chunks.length && tiers.length > 0) {
    tiers = ['compression-failed-fallback'];
  }

  logger.info('✅ Compression pipeline complete:', {
    originalChunks: chunks.length,
    finalChunks: safeChunks.length,
    reduction: `${((1 - safeChunks.length / chunks.length) * 100).toFixed(1)}%`,
    tiers: tiers
  });

  return { chunks: safeChunks, tiers };
}

/**
 * Apply adaptive filtering with fallback strategies
 * Tier 1: Pre-Filtering - Score-based filtering and QuerySpec matching
 * 
 * @param chunks - Chunks to filter
 * @param querySpec - QuerySpec for filtering criteria
 * @returns Filtered chunks (guaranteed non-empty)
 */
function applyAdaptiveFiltering(
  chunks: SearchResult[],
  querySpec: QuerySpec
): SearchResult[] {
  // ✅ Use utility function instead of inline check
  const requiresExhaustive = isExhaustiveQuery(querySpec);

  logger.info('🔍 Pre-filtering chunks:', {
    inputChunks: chunks.length,
    querySpecIntent: querySpec.intent,
    hasParties: (querySpec.parties?.length || 0) > 0,
    hasExactIdentifiers: (querySpec.exactIdentifiers?.length || 0) > 0,
    requiresExhaustive
  });

  // ✅ Use constants from config instead of magic numbers
  let scoreThreshold: number = requiresExhaustive
    ? SCORE_THRESHOLDS.EXHAUSTIVE
    : SCORE_THRESHOLDS.NORMAL;

  // Filter by QuerySpec and score threshold
  let filtered = filterByQuerySpec(chunks, querySpec, scoreThreshold);

  // ✅ Use logging helper for consistent format
  logFilteringStage('After QuerySpec filtering', chunks.length, filtered.length, {
    scoreThreshold,
    requiresExhaustive
  });

  // ✅ CRITICAL: If exhaustive query and filtering removed too many chunks, be less aggressive
  // Use constant from config for threshold
  if (requiresExhaustive && filtered.length < chunks.length * SAFETY_LIMITS.FILTERING_RETRY_THRESHOLD) {
    logger.warn('⚠️ Exhaustive query: Pre-filtering removed >50% of chunks, using relaxed threshold:', {
      originalChunks: chunks.length,
      filteredChunks: filtered.length,
      reductionPercent: `${((1 - filtered.length / chunks.length) * 100).toFixed(1)}%`
    });
    // Retry with relaxed threshold (no score filtering)
    scoreThreshold = SCORE_THRESHOLDS.RELAXED as number;
    filtered = filterByQuerySpec(chunks, querySpec, scoreThreshold);
    logFilteringStage('After relaxed filtering', chunks.length, filtered.length, {
      scoreThreshold: SCORE_THRESHOLDS.RELAXED
    });
  }

  // ✅ Use constants from config for document diversity
  const maxChunksPerDoc = requiresExhaustive
    ? DOCUMENT_DIVERSITY.MAX_CHUNKS_PER_DOC_EXHAUSTIVE
    : DOCUMENT_DIVERSITY.MAX_CHUNKS_PER_DOC_NORMAL;
  const minDocuments = requiresExhaustive
    ? DOCUMENT_DIVERSITY.MIN_DOCUMENTS_EXHAUSTIVE
    : DOCUMENT_DIVERSITY.MIN_DOCUMENTS_NORMAL;

  filtered = ensureDocumentDiversity(filtered, maxChunksPerDoc, minDocuments);

  logFilteringStage('After document diversity', chunks.length, filtered.length, {
    maxChunksPerDoc,
    minDocuments
  });

  // ✅ Use safety check helper instead of inline logic
  return ensureNonEmptyChunks(
    filtered,
    chunks,
    'pre-filtering',
    SAFETY_LIMITS.MAX_FALLBACK_CHUNKS
  );
}

/**
 * Pre-filter chunks using adaptive filtering
 * @deprecated Use applyAdaptiveFiltering instead
 */
function preFilterChunksHeuristic(
  chunks: SearchResult[],
  querySpec: QuerySpec
): SearchResult[] {
  return applyAdaptiveFiltering(chunks, querySpec);
}

/**
 * Tier 2: Document Compression
 * Keep top chunks per document
 */
function compressDocumentsHeuristic(chunks: SearchResult[]): SearchResult[] {
  const docMap = new Map<string, SearchResult[]>();

  // Group by document
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docMap.has(docId)) {
      docMap.set(docId, []);
    }
    docMap.get(docId)!.push(chunk);
  }

  // Select top chunks per document
  const selected: SearchResult[] = [];
  for (const [docId, docChunks] of docMap.entries()) {
    // Sort by score
    const sorted = [...docChunks].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    // Keep top 10, or top 5 if document has >20 chunks
    const limit = docChunks.length > 20 ? 5 : 10;
    selected.push(...sorted.slice(0, limit));
  }

  return selected;
}

/**
 * Tier 3: Smart Selection
 * Multi-criteria scoring with diversity constraints
 */
function selectChunksIntelligent(
  chunks: SearchResult[],
  querySpec: QuerySpec
): SearchResult[] {
  // Use diversity-aware selection
  return selectWithDiversity(chunks, 200, 5, 30, querySpec);
}

/**
 * Tier 4: Snippet Extraction
 * Extract relevant snippets around keywords
 */
function extractSnippetsOptimized(
  chunks: SearchResult[],
  querySpec: QuerySpec
): SearchResult[] {
  const keywords = extractKeywordsFromQuerySpec(querySpec);

  return chunks.map(chunk => {
    const originalText = chunk.text || '';
    const snippet = extractSnippetAroundKeywords(originalText, keywords, 200);

    // Create new chunk with extracted snippet
    // ✅ CRITICAL: Preserve original text in metadata for structured extraction
    return {
      ...chunk,
      text: snippet,
      metadata: {
        ...chunk.metadata,
        originalText: originalText,  // Preserve original text for structured extraction
        originalLength: originalText.length,
        snippetLength: snippet.length
      }
    };
  });
}

/**
 * Tier 5: Final Assembly
 * Truncate by token limit
 */
function truncateByTokensFinal(
  chunks: SearchResult[],
  maxTokens: number,
  tokenCounter: (text: string) => number
): SearchResult[] {
  let totalTokens = 0;
  const selected: SearchResult[] = [];

  for (const chunk of chunks) {
    const chunkTokens = tokenCounter(chunk.text || '');
    if (totalTokens + chunkTokens <= maxTokens) {
      selected.push(chunk);
      totalTokens += chunkTokens;
    } else {
      break;
    }
  }

  return selected;
}

/**
 * Build clean RAG context from chunks
 */
function buildCleanRAGContext(
  chunks: SearchResult[],
  documents: Array<{ doc_id: string; doc_name: string; chunk_count: number; best_score: number }>,
  metadata: { compressionApplied: boolean; compressionTiers?: string[] }
): CleanRAGContext {
  const context = buildStructuredContext(chunks);
  const estimatedTokens = estimateTokensForContext(context);

  return {
    chunks,
    documents,
    context,
    metadata: {
      totalChunks: chunks.length,
      totalDocuments: documents.length,
      estimatedTokens,
      compressionApplied: metadata.compressionApplied,
      compressionTiers: metadata.compressionTiers
    }
  };
}

