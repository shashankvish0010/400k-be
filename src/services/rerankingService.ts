/**
 * Semantic Reranking Service
 *
 * Reranks search results based on semantic relevance to the query.
 * Implements ACE pin-protection and intent-aware Jina query enrichment
 * to prevent entity-specific chunks from being silently dropped.
 */

import { RerankingOptions } from '../types/retrievalStrategies';
import { SearchResult } from './searchService';
import { trackError } from './monitoringService';
import { QuerySpec } from '../types/queryTransformation';
import { jinaAdapter } from '../clients/adapters/jinaAdapter';
import { isExhaustiveQuery, isEntityLookupIntent } from '../utils/querySpecUtils';
import { extractExactMatches } from '../utils/exactMatchDetection';
import { RERANKING_LIMITS, ACE_PIN_BUDGET } from '../config/retrievalConfig';
import logger from '../utils/logger';

/** Source tag written by the retrieval layer onto ACE-strategy chunks */
const ACE_SOURCE_TAG = 'ace' as const;

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Rerank results based on semantic relevance
 * Preserves exact matches at the top
 * Supports dynamic filtering by score threshold
 */
export async function rerankResults(
  query: string,
  results: SearchResult[],
  topKOrOptions?: number | { topK?: number; returnAll?: boolean; minScore?: number; maxLimit?: number; querySpec?: QuerySpec }
): Promise<SearchResult[]> {
  if (results.length === 0) {
    return [];
  }

  // Parse options
  const options = typeof topKOrOptions === 'object' ? topKOrOptions : { topK: topKOrOptions };
  const topK = options.topK ?? 20;
  const returnAll = options.returnAll ?? false;
  const minScore = options.minScore;
  const maxLimit = options.maxLimit;

  logger.info('🔄 Starting semantic reranking:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    inputResults: results.length,
    topK,
    returnAll,
    minScore,
    maxLimit
  });

  try {
    const querySpec = typeof topKOrOptions === 'object' ? topKOrOptions.querySpec : undefined;

    // ── Step A: Exact-string match preservation ───────────────────────────────
    const exactMatches = extractExactMatches(query);
    const chunksWithExactMatches: SearchResult[] = [];
    const chunksWithoutExactMatches: SearchResult[] = [];

    if (exactMatches.length > 0) {
      results.forEach(chunk => {
        const chunkText = (chunk.text || '').toUpperCase();
        const hasExactMatch = exactMatches.some(match =>
          chunkText.includes(match.toUpperCase())
        );
        if (hasExactMatch) {
          chunksWithExactMatches.push(chunk);
        } else {
          chunksWithoutExactMatches.push(chunk);
        }
      });
      logger.info('🎯 Exact match preservation:', {
        exactMatches,
        chunksWithExactMatches: chunksWithExactMatches.length,
        chunksWithoutExactMatches: chunksWithoutExactMatches.length
      });
    } else {
      chunksWithoutExactMatches.push(...results);
    }

    // ── Step B: ACE pin-protection ────────────────────────────────────────────
    // ACE chunks are retrieved via strict entity filters (match_phrase: party name).
    // A generic Jina query may rank them below unrelated docs, causing entity-specific
    // context to be discarded. We pin the top ACE_PIN_BUDGET ACE chunks so they always
    // survive into the final result set, independent of their absolute Jina score.
    const aceChunks: SearchResult[] = [];
    const nonAceChunks: SearchResult[] = [];

    chunksWithoutExactMatches.forEach(chunk => {
      if (chunk.metadata?.['_retrievalSource'] === ACE_SOURCE_TAG) {
        aceChunks.push(chunk);
      } else {
        nonAceChunks.push(chunk);
      }
    });

    const pinnedAceChunks = aceChunks.slice(0, ACE_PIN_BUDGET);
    const unpinnedAceChunks = aceChunks.slice(ACE_PIN_BUDGET);

    if (pinnedAceChunks.length > 0) {
      logger.info('🏷️ ACE pin-protection applied:', {
        totalAceChunks: aceChunks.length,
        pinnedCount: pinnedAceChunks.length,
        unpinnedCount: unpinnedAceChunks.length,
        pisBudget: ACE_PIN_BUDGET,
        isEntityIntent: isEntityLookupIntent(querySpec)
      });
    }

    // Jina reranks the non-pinned population (all non-ACE + overflow ACE chunks)
    const rerankCandidates = [...nonAceChunks, ...unpinnedAceChunks];

    // ── Step C: Jina reranking of non-pinned candidates ──────────────────────
    const requiresExhaustive = isExhaustiveQuery(querySpec);
    const rerankLimit = requiresExhaustive
      ? RERANKING_LIMITS.EXHAUSTIVE
      : RERANKING_LIMITS.NORMAL;

    const candidatesToRerank = rerankCandidates.slice(0, Math.min(rerankLimit, rerankCandidates.length));

    logger.info('📊 Reranking configuration:', {
      requiresExhaustive,
      rerankLimit,
      candidatesToRerank: candidatesToRerank.length,
      totalChunksWithoutExactMatches: chunksWithoutExactMatches.length,
      acePinned: pinnedAceChunks.length,
      nonAceCandidates: nonAceChunks.length
    });

    const reranked = candidatesToRerank.length > 0
      ? await batchRerank(query, candidatesToRerank, querySpec)
      : [];

    // ── Step D: Compose final ordered result ─────────────────────────────────
    // Order: [exact matches] → [pinned ACE top-N] → [Jina-reranked non-ACE] → [remaining]
    const remaining = rerankCandidates.slice(candidatesToRerank.length);
    const combined = [
      ...chunksWithExactMatches,  // 1. Exact string matches — always at top
      ...pinnedAceChunks,          // 2. ACE pin-protected entity chunks
      ...reranked,                  // 3. Jina-scored non-ACE chunks
      ...remaining                  // 4. Overflow (if any, past rerankLimit)
    ];

    // Apply dynamic filtering if enabled
    let finalResults: SearchResult[];

    // ── Step E: Build the scored pool for threshold filtering ────────────────
    // Jina scores are 0-1; OpenSearch scores can be >100. We only filter the Jina-scored
    // population so that un-scored 'remaining' chunks cannot flood the results.
    // Pinned ACE chunks bypass the score filter — they are already entity-guaranteed.
    const isJinaScored = reranked.length > 0 && reranked.some(r => r.score !== undefined && r.score <= 1.0);

    const scoredCombined = [
      ...chunksWithExactMatches, // Always included — exact string matches
      ...pinnedAceChunks,         // Always included — ACE pin-protected
      ...reranked                  // Jina-scored pool — subject to minScore filter
    ];

    // Include overflow only when not filtering (or when Jina didn't fire)
    if (!isJinaScored || !returnAll || minScore === undefined) {
      scoredCombined.push(...remaining);
    }

    if (returnAll && minScore !== undefined) {
      // Pinned ACE chunks bypass the score filter — they earned their spot via entity filters,
      // not Jina scoring, so applying minScore to them is semantically incorrect.
      const pinned = scoredCombined.filter(
        c => c.metadata?.['_retrievalSource'] === ACE_SOURCE_TAG
          && chunksWithExactMatches.indexOf(c) === -1  // not already in exact matches
      );
      const scorable = scoredCombined.filter(
        c => c.metadata?.['_retrievalSource'] !== ACE_SOURCE_TAG
          || chunksWithExactMatches.indexOf(c) !== -1
      );

      const scoreFiltered = scorable.filter(chunk => (chunk.score || 0) >= minScore);

      // Merge: pinned ACE first (already ordered by OpenSearch relevance), then score-filtered
      const merged = deduplicateByChunkId([...chunksWithExactMatches, ...pinned, ...scoreFiltered]);
      finalResults = merged;

      // Apply the intent-aware max limit (hard floor already enforced by retrievalService)
      if (maxLimit !== undefined && finalResults.length > maxLimit) {
        finalResults = finalResults.slice(0, maxLimit);
        logger.info('📊 Max limit applied:', {
          beforeLimit: merged.length,
          afterLimit: finalResults.length,
          acePinned: pinned.length,
          scoreFiltered: scoreFiltered.length
        });
      }

      logger.info('🎯 Dynamic filtering applied:', {
        totalConsidered: scoredCombined.length,
        qualifiedByScore: scoredCombined.filter(c => (c.score || 0) >= minScore).length,
        finalCount: finalResults.length,
        minScore,
        avgScore: finalResults.length > 0
          ? finalResults.reduce((sum, c) => sum + (c.score || 0), 0) / finalResults.length
          : 0
      });
    } else if (returnAll) {
      // Return all without filtering
      finalResults = scoredCombined;
    } else {
      // Traditional topK approach
      finalResults = combined.slice(0, topK);
    }

    logger.info('✅ Reranking complete:', {
      exactMatchesPreserved: chunksWithExactMatches.length,
      acePinned: pinnedAceChunks.length,
      reranked: reranked.length,
      finalResults: finalResults.length,
      method: returnAll ? (minScore !== undefined ? 'dynamic-filter' : 'all') : 'topK'
    });

    return finalResults;
  } catch (error) {
    logger.error('❌ Reranking failed:', error);

    // Track error metrics
    const errorMessage = error instanceof Error ? error.message : String(error);
    trackError({
      operation: 'reranking',
      errorType: 'retryable', // Reranking failures are typically retryable
      errorMessage,
      timestamp: new Date(),
      context: {
        query: query.substring(0, 100),
        resultsCount: results.length
      }
    });

    // Return original results on error
    const fallbackTopK = typeof topKOrOptions === 'object' ? (topKOrOptions.topK ?? 20) : topKOrOptions;
    return results.slice(0, fallbackTopK);
  }
}

/**
 * Calculate relevance score for a single chunk
 * @deprecated - Replaced by Jina Reranker API in batchRerank
 */
async function calculateRelevanceScore(
  query: string,
  chunk: SearchResult
): Promise<number> {
  // Retaining the signature but throwing since we now use Jina
  logger.warn('calculateRelevanceScore is deprecated and should not be used. Using Jina API instead.');
  return chunk.score || 0;
}

/**
 * Deduplicates chunks by chunk_id, preserving first occurrence (highest priority).
 */
function deduplicateByChunkId(chunks: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return chunks.filter(c => {
    const key = c.chunk_id || c._id || '';
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Build an enriched Jina query string for entity-lookup intents.
 *
 * For SPECIFIC_CASE_LOOKUP / MATTER_SUMMARY / COUNTRY_CASES, appending the extracted
 * party names gives the cross-encoder a stronger signal that chunks mentioning those
 * parties are directly relevant — without altering the semantic intent of the query.
 */
function buildJinaQuery(query: string, querySpec: QuerySpec | undefined): string {
  if (!isEntityLookupIntent(querySpec)) {
    return query;
  }
  const parties = querySpec?.parties?.filter(Boolean) ?? [];
  if (parties.length === 0) {
    return query;
  }
  const enriched = `${query} — concerning ${parties.join(', ')}`;
  logger.debug('🔍 Jina query enriched for entity intent:', {
    intent: querySpec?.intent,
    original: query,
    enriched,
    parties
  });
  return enriched;
}

async function batchRerank(
  query: string,
  chunks: SearchResult[],
  querySpec?: QuerySpec
): Promise<SearchResult[]> {
  if (chunks.length === 0) {
    return [];
  }

  // For entity-lookup intents, enrich the Jina query with extracted party names so the
  // cross-encoder gives stronger signal to chunks mentioning those specific entities.
  const jinaQuery = buildJinaQuery(query, querySpec);

  try {
    // Extract document strings for Jina, ensuring no empty strings match the cross-encoder's expectations.
    // Jina v3 (and some Pydantic-based APIs) can throw 500 errors if an input is an empty string.
    const documents = chunks.map(chunk => {
      const text = (chunk.text || '').trim();
      return text.length > 0 ? text : ' '; // Space fallback for empty chunks
    });

    // Call the Jina API in batches of 500 (optimized for new 50M TPM paid tier)
    // This allows processing most 'NORMAL' (400) and 'EXHAUSTIVE' (500) queries in a single call.
    const BATCH_SIZE = 500;
    const scoredChunks: { chunk: SearchResult; score: number }[] = [];

    const emptyCount = documents.filter(d => d === ' ').length;
    logger.info(`🚀 Starting Jina Rerank for ${documents.length} chunks in batches of ${BATCH_SIZE} (Paid Tier Mode)...`, {
      jinaQueryEnriched: jinaQuery !== query,
      intent: querySpec?.intent,
      emptyChunksSanitized: emptyCount
    });

    for (let i = 0; i < documents.length; i += BATCH_SIZE) {
      // Rate limiting wait removed as user has upgraded to 50,000,000 TPM tier.
      // We can now process hundreds of chunks nearly instantaneously.

      const batchDocs = documents.slice(i, i + BATCH_SIZE);
      const batchChunks = chunks.slice(i, i + BATCH_SIZE);

      const jinaResponse = await jinaAdapter.rerank(jinaQuery, batchDocs);
      const results = jinaResponse.results;

      // Safety check just in case Jina returns fewer results than we sent
      if (results.length !== batchDocs.length) {
        logger.warn(`⚠️ Jina returned ${results.length} results for batch of ${batchDocs.length} chunks.`);
      }

      for (const result of results) {
        const originalChunk = batchChunks[result.index];
        if (originalChunk) {
          scoredChunks.push({
            chunk: originalChunk,
            score: result.relevance_score
          });
        }
      }

      // Add back any chunks that might have been dropped in this batch
      if (results.length < batchChunks.length) {
        const scoredIndices = new Set(results.map(r => r.index));
        for (let j = 0; j < batchChunks.length; j++) {
          if (!scoredIndices.has(j)) {
            scoredChunks.push({
              chunk: batchChunks[j],
              score: batchChunks[j].score || 0
            });
          }
        }
      }
    }

    // Ensure it's sorted by score descending (it should be already from Jina, but just in case)
    scoredChunks.sort((a, b) => b.score - a.score);

    return scoredChunks.map(item => ({
      ...item.chunk,
      score: item.score
    }));

  } catch (error) {
    logger.error('❌ Jina batch reranking failed, falling back to original scores:', error);
    // Fallback: return chunks with their original scores sorted
    const fallbackChunks = chunks.map(chunk => ({
      chunk,
      score: chunk.score || 0
    }));
    fallbackChunks.sort((a, b) => b.score - a.score);
    return fallbackChunks.map(item => item.chunk);
  }
}

