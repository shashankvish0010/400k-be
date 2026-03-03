/**
 * Parent Chunk Retriever (Phase 2 — Small-to-Big Retrieval)
 *
 * For each surviving reranked chunk, fetches surrounding sibling chunks
 * (same doc_id, adjacent page range) from OpenSearch to provide richer
 * parent context. Merges sibling text into the chunk's text as padding.
 *
 * Benefits:
 * - Fragmented chunks that reference earlier paragraphs get full context
 * - Legal reasoning chains (which span multiple pages) stay coherent
 * - CRAG gatekeeper gets more complete evidence per chunk block
 *
 * Uses real field names from the live index:
 *   page_start, page_end (window bounds) — NOT start_index/end_index (char offsets)
 *   source_context ("Page: 17") — human-readable section label
 *
 * Note: _source projection explicitly excludes embedding to avoid
 * re-fetching the 1,536-float vector payload.
 */

import logger from '../utils/logger';
import { SearchResult } from './searchService';

// ─────────────────────────────────────────────────────────────────────────────
// OpenSearch client (reuse the existing request utility)
// ─────────────────────────────────────────────────────────────────────────────

const OS_ENDPOINT = process.env.OPENSEARCH_ENDPOINT || process.env.OS_ENDPOINT || 'http://localhost:9200';
const CHUNKS_INDEX = process.env.OS_CHUNKS_INDEX || 'index-v2';
const OS_USERNAME = process.env.OPENSEARCH_USERNAME || '';
const OS_PASSWORD = process.env.OPENSEARCH_PASSWORD || '';

async function osRequest(path: string, body: object): Promise<any> {
    const url = `${OS_ENDPOINT}${path}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    if (OS_USERNAME && OS_PASSWORD) {
        headers['Authorization'] = `Basic ${Buffer.from(`${OS_USERNAME}:${OS_PASSWORD}`).toString('base64')}`;
    }

    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        throw new Error(`OpenSearch request failed: ${res.status} ${res.statusText}`);
    }

    return res.json();
}

// ─────────────────────────────────────────────────────────────────────────────
// Sibling fetcher
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetches sibling chunks for a single chunk — same doc, adjacent page window.
 */
async function fetchSiblings(chunk: SearchResult, windowSize = 1): Promise<SearchResult[]> {
    const pageFrom = (chunk.page_start ?? chunk.page_number ?? 1) - windowSize;
    const pageTo = (chunk.page_end ?? chunk.page_number ?? 1) + windowSize;

    const siblingQuery = {
        query: {
            bool: {
                must: [
                    { term: { doc_id: chunk.doc_id } },
                    {
                        range: {
                            page_number: {
                                gte: Math.max(1, pageFrom),
                                lte: pageTo,
                            },
                        },
                    },
                ],
                must_not: [
                    // Exclude the chunk itself
                    { term: { chunk_id: chunk.chunk_id } },
                ],
            },
        },
        // ❌ Never fetch embedding — ~6 KB of floats per sibling, unneeded
        _source: [
            'chunk_id', 'doc_id', 'text', 'source_context', 's3_key',
            'page_number', 'page_start', 'page_end',
            'parties', 'case_numbers', 'dates', 'topics', 'jurisdictions',
            'original_file_name', 'created_at',
        ],
        size: 5,
        sort: [{ page_number: { order: 'asc' } }],
    };

    try {
        const response = await osRequest(`/${CHUNKS_INDEX}/_search`, siblingQuery);
        return (response.hits?.hits || []).map((hit: any) => ({
            _id: hit._id,
            chunk_id: hit._source.chunk_id,
            doc_id: hit._source.doc_id,
            text: hit._source.text,
            page_number: hit._source.page_number,
            page_start: hit._source.page_start,
            page_end: hit._source.page_end,
            source_context: hit._source.source_context,
            parties: hit._source.parties,
            case_numbers: hit._source.case_numbers,
            dates: hit._source.dates,
            topics: hit._source.topics,
            jurisdictions: hit._source.jurisdictions,
            original_file_name: hit._source.original_file_name,
            created_at: hit._source.created_at,
            score: hit._score || 0,
        }));
    } catch (error) {
        logger.warn('⚠️ Small-to-Big: Failed to fetch siblings for chunk:', {
            chunk_id: chunk.chunk_id,
            doc_id: chunk.doc_id,
            error: String(error),
        });
        return [];
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

export interface SmallToBigOptions {
    windowSize?: number;    // ±N pages to consider (default: 1)
    maxConcurrency?: number; // Max parallel OS requests (default: 5)
}

/**
 * Enriches a list of chunks with their parent/sibling context from OpenSearch.
 *
 * For each chunk, sibling chunks in the same doc and adjacent page range are
 * retrieved and their text is prepended/appended to the chunk's text.
 *
 * @param chunks - Reranked chunks to enrich
 * @param options - Configuration options
 * @returns Enriched chunks with parent context merged
 */
export async function enrichWithParentContext(
    chunks: SearchResult[],
    options: SmallToBigOptions = {}
): Promise<SearchResult[]> {
    const { windowSize = 1, maxConcurrency = 5 } = options;

    if (chunks.length === 0) return chunks;

    logger.info('🔍 Small-to-Big: Enriching chunks with parent context...', {
        chunkCount: chunks.length,
        windowSize,
    });

    const enriched: SearchResult[] = [];
    const seenChunkIds = new Set(chunks.map(c => c.chunk_id));

    // Process in batches to control concurrency
    for (let i = 0; i < chunks.length; i += maxConcurrency) {
        const batch = chunks.slice(i, i + maxConcurrency);

        const enrichedBatch = await Promise.all(
            batch.map(async (chunk) => {
                const siblings = await fetchSiblings(chunk, windowSize);

                if (siblings.length === 0) {
                    return chunk; // No siblings found, return as-is
                }

                // Merge sibling text: before + chunk + after
                const before = siblings
                    .filter(s => (s.page_number ?? 0) < (chunk.page_number ?? 0))
                    .sort((a, b) => (a.page_number ?? 0) - (b.page_number ?? 0))
                    .map(s => s.text)
                    .join('\n');

                const after = siblings
                    .filter(s => (s.page_number ?? 0) > (chunk.page_number ?? 0))
                    .sort((a, b) => (a.page_number ?? 0) - (b.page_number ?? 0))
                    .map(s => s.text)
                    .join('\n');

                const enrichedText = [before, chunk.text, after]
                    .filter(Boolean)
                    .join('\n\n[...]\n\n');

                // Track sibling IDs to avoid duplicates in final chunk list
                siblings.forEach(s => seenChunkIds.add(s.chunk_id));

                return {
                    ...chunk,
                    text: enrichedText,
                };
            })
        );

        enriched.push(...enrichedBatch);
    }

    const totalTextGrowth = enriched.reduce((acc, c) => acc + c.text.length, 0) -
        chunks.reduce((acc, c) => acc + c.text.length, 0);

    logger.info('✅ Small-to-Big enrichment complete:', {
        originalChunkCount: chunks.length,
        enrichedChunkCount: enriched.length,
        totalTextGrowthChars: totalTextGrowth,
    });

    return enriched;
}
