/**
 * Document Family Grouper (Phase 1 — New RAG Pipeline)
 *
 * Groups retrieval chunks by document family (doc_id), computes a cumulative
 * relevance score for each family, and returns only chunks from the top-N
 * most relevant documents.
 *
 * This eliminates the "lost in the middle" problem: instead of feeding
 * 1,500 flat chunks to Jina, only chunks from the highest-value documents
 * proceed — maintaining legal coherence while reducing payload size ~70-80%.
 *
 * ACE-tagged documents receive a score multiplier to ensure entity-specific
 * documents (matched via parties/identifiers) are never dropped.
 */

import logger from '../utils/logger';
import { SearchResult } from './searchService';
import { DOC_FAMILY_GROUPING } from '../config/retrievalConfig';
import { QuerySpec } from '../types/queryTransformation';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface DocFamily {
    doc_id: string;
    original_file_name?: string;
    /** Peak score (max individual chunk score) within this document family */
    peakScore: number;
    /** Boosted score (after applying ACE bonus if applicable) */
    boostedScore: number;
    /** True if ≥1 chunk in this family is ACE-tagged */
    acePinned: boolean;
    /** All chunks belonging to this family */
    chunks: SearchResult[];
}

export interface DocFamilyGroupResult {
    topFamilies: DocFamily[];
    allFamilies: DocFamily[];
    droppedFamilyCount: number;
    droppedChunkCount: number;
    keptChunkCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Core Grouping Logic
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Groups chunks by doc_id into DocFamily objects.
 */
export function groupByDocFamily(chunks: SearchResult[]): DocFamily[] {
    const familyMap = new Map<string, DocFamily>();

    for (const chunk of chunks) {
        // ACCURACY FIX: Group by S3 URL first, then doc_id. 
        // Different doc_ids might point to the same S3 object (e.g. revisions, duplicates).
        // By grouping on the S3 binary source, we create a more complete "Whole Document" picture.
        const familyKey = chunk.s3_url || chunk.doc_id;
        if (!familyKey) continue;

        if (!familyMap.has(familyKey)) {
            familyMap.set(familyKey, {
                doc_id: chunk.doc_id || familyKey,
                original_file_name: chunk.original_file_name,
                peakScore: 0,
                boostedScore: 0,
                acePinned: false,
                chunks: [],
            });
        }

        const family = familyMap.get(familyKey)!;
        family.chunks.push(chunk);

        // Check if this chunk is ACE-tagged
        if ((chunk as any).metadata?._retrievalSource === 'ace' ||
            (chunk as any)._retrievalSource === 'ace') {
            family.acePinned = true;
        }
    }


    const families = Array.from(familyMap.values());
    const aceScoringBonus = DOC_FAMILY_GROUPING.ACE_FAMILY_SCORE_BONUS;

    for (const family of families) {
        // Calculate peak score (max score among all chunks in family)
        // This ensures a 1-page PO with a high match beats a 50-page Motion with mediocre matches.
        const peakScore = Math.max(...family.chunks.map(c => c.score || 0));
        family.peakScore = peakScore;

        // Apply ACE bonus to the peak score
        const bonusMultiplier = family.acePinned ? aceScoringBonus : 1.0;
        family.boostedScore = peakScore * bonusMultiplier;
    }

    return families;
}

/**
 * Returns the top-N document families by boosted score.
 * Intent-aware: uses different N per query intent.
 */
export function filterTopNFamilies(
    families: DocFamily[],
    querySpec?: QuerySpec
): DocFamily[] {
    const intent = querySpec?.intent as string | undefined;
    const topN = getTopNForIntent(intent);

    if (families.length <= topN) {
        return families; // No filtering needed
    }

    // Sort by boostedScore descending, then by chunk count as tiebreaker
    return families
        .sort((a, b) => b.boostedScore - a.boostedScore || b.chunks.length - a.chunks.length)
        .slice(0, topN);
}

/**
 * Flattens document families back to a flat SearchResult array,
 * ordered by family rank (highest family first, then by chunk score within family).
 */
export function flattenFamilies(families: DocFamily[]): SearchResult[] {
    const result: SearchResult[] = [];
    for (const family of families) {
        // Sort chunks within family by score descending
        const sortedChunks = [...family.chunks].sort((a, b) => (b.score || 0) - (a.score || 0));
        result.push(...sortedChunks);
    }
    return result;
}

/**
 * Merges chunks within each document family into a single "Document Representative" chunk.
 * This preserves legal context by joining fragmented sections (Header + Body + Footer).
 *
 * This is "Phase 6" of the RAG pipeline, ensuring Jina and RLM see the full picture.
 */
export function reconstructDocumentFamilies(families: DocFamily[]): SearchResult[] {
    const reconstructed: SearchResult[] = [];

    for (const family of families) {
        if (family.chunks.length === 0) continue;

        // 1. Sort chunks chronologically/logically (Page ASC, then Offset ASC)
        const sortedChunks = [...family.chunks].sort((a, b) => {
            const pageA = a.page_number || 0;
            const pageB = b.page_number || 0;
            if (pageA !== pageB) return pageA - pageB;
            return (a.page_start || 0) - (b.page_start || 0);
        });

        // 2. Join text with markers to help LLM distinguish boundaries
        const fullText = sortedChunks
            .map(c => c.text)
            .join('\n\n[--- Document Segment ---]\n\n');

        // 3. Create representative chunk
        // We use the highest-scoring chunk as a template for metadata, but override text/score
        const templateChunk = sortedChunks.sort((a, b) => (b.score || 0) - (a.score || 0))[0];

        const representative: SearchResult = {
            ...templateChunk, // Keep original metadata (parties, dates, etc.)
            text: fullText,
            score: family.boostedScore, // Use boosted family score for reranking
            // Add internal flags for downstream processing
            _reconstructed: true,
            _segmentCount: sortedChunks.length,
        };

        reconstructed.push(representative);
    }

    return reconstructed;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Applies document family grouping to a flat list of chunks.
 *
 * @param chunks - Raw retrieval results (post-merger, pre-Jina)
 * @param querySpec - Query specification (used for intent-aware top-N)
 * @returns Filtered flat chunk list from top-N document families only
 */
export function applyDocumentFamilyGrouping(
    chunks: SearchResult[],
    querySpec?: QuerySpec
): DocFamilyGroupResult {
    const before = chunks.length;

    if (before === 0) {
        return {
            topFamilies: [],
            allFamilies: [],
            droppedFamilyCount: 0,
            droppedChunkCount: 0,
            keptChunkCount: 0,
        };
    }

    const allFamilies = groupByDocFamily(chunks);

    // Sort all families for logging
    const sortedAll = [...allFamilies].sort((a, b) => b.boostedScore - a.boostedScore);

    const topFamilies = filterTopNFamilies(sortedAll, querySpec);
    const droppedFamilyCount = allFamilies.length - topFamilies.length;
    const keptChunks = flattenFamilies(topFamilies);
    const keptChunkCount = keptChunks.length;
    const droppedChunkCount = before - keptChunkCount;

    logger.info('📁 Doc family grouping applied:', {
        totalChunksBefore: before,
        totalFamilies: allFamilies.length,
        topNFamilies: topFamilies.length,
        droppedFamilies: droppedFamilyCount,
        keptChunks: keptChunkCount,
        droppedChunks: droppedChunkCount,
        intent: querySpec?.intent,
        topFamilySample: topFamilies.slice(0, 5).map(f => ({
            doc_id: f.doc_id,
            file: f.original_file_name,
            boostedScore: f.boostedScore.toFixed(3),
            chunks: f.chunks.length,
            acePinned: f.acePinned,
        })),
    });

    return {
        topFamilies,
        allFamilies: sortedAll,
        droppedFamilyCount,
        droppedChunkCount,
        keptChunkCount,
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function getTopNForIntent(intent?: string): number {
    if (!intent) return DOC_FAMILY_GROUPING.TOP_N.DEFAULT;
    const key = intent.toUpperCase() as keyof typeof DOC_FAMILY_GROUPING.TOP_N;
    return DOC_FAMILY_GROUPING.TOP_N[key] ?? DOC_FAMILY_GROUPING.TOP_N.DEFAULT;
}
