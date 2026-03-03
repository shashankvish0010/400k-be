/**
 * Markdown Context Formatter (Phase 3 — New RAG Pipeline)
 *
 * Transforms a flat list of SearchResult chunks into a single structured
 * Markdown document. Each chunk becomes a clearly delimited block with:
 *   - ### header: document title + doc_id (citation anchor)
 *   - Metadata line: dates, parties, case numbers, jurisdictions, topics
 *   - #### subheader: source_context (e.g. "Page: 17") or page number
 *   - Text body
 *
 * Benefits over plain-text/JSON context:
 * 1. LLMs parse Markdown structure more reliably than raw JSON
 * 2. `[doc_id]` in the ### header enables citation-grounded responses
 * 3. Metadata is human-scannable and LLM-parseable
 * 4. Reduces hallucinations on legal boilerplate (structure anchors claims)
 */

import logger from '../utils/logger';
import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';

// ─────────────────────────────────────────────────────────────────────────────
// Template
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Formats a single chunk as a Markdown block.
 * Uses real field names from the OpenSearch index (confirmed via Open.md dump).
 */
export function formatChunkAsMarkdown(chunk: SearchResult): string {
    // Use original_file_name as doc title if available, otherwise fall back to doc_id
    const docTitle = chunk.original_file_name || chunk.doc_id;

    // Metadata fields — all arrays, joined for readability
    const dates = (chunk.dates || []).join(', ') || 'N/A';
    const parties = (chunk.parties || []).join(' | ') || 'N/A';
    const caseNos = (chunk.case_numbers || []).join(', ') || 'N/A';
    const jurisdictions = (chunk.jurisdictions || []).join(', ') || 'N/A';
    const topics = (chunk.topics || []).join(', ') || 'N/A';

    // Section label: prefer source_context ("Page: 17"), fall back to page_number
    const sectionLabel = chunk.source_context || (chunk.page_number ? `Page ${chunk.page_number}` : 'Section');

    const lines = [
        `### ${docTitle} [${chunk.doc_id}]`,
        `**Dates:** ${dates}`,
        `**Parties:** ${parties}`,
        `**Case Nos:** ${caseNos}`,
        `**Jurisdictions:** ${jurisdictions} | **Topics:** ${topics}`,
        `#### ${sectionLabel}`,
        ``,
        chunk.text || '',
        ``,
        `---`,
    ];

    return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

export interface MarkdownFormatResult {
    markdownContext: string;
    chunkCount: number;
    /** Map from sequential index → doc_id for CRAG gatekeeper parsing */
    chunkIndexMap: Map<number, string>;
}

/**
 * Formats a list of chunks as a single Markdown context document.
 *
 * @param chunks - Reranked, parent-enriched chunks to format
 * @param querySpec - Query specification (used for logging)
 * @returns The full Markdown context string + metadata
 */
export function formatChunksAsMarkdown(
    chunks: SearchResult[],
    querySpec?: QuerySpec
): MarkdownFormatResult {
    if (chunks.length === 0) {
        return { markdownContext: '', chunkCount: 0, chunkIndexMap: new Map() };
    }

    const chunkIndexMap = new Map<number, string>();
    const blocks: string[] = [];

    chunks.forEach((chunk, idx) => {
        chunkIndexMap.set(idx, chunk.doc_id);
        blocks.push(formatChunkAsMarkdown(chunk));
    });

    const markdownContext = blocks.join('\n\n');

    logger.info('📝 Markdown context formatted:', {
        chunkCount: chunks.length,
        intent: querySpec?.intent,
        sampleBlock: blocks[0]?.substring(0, 200),
        totalChars: markdownContext.length,
    });

    return {
        markdownContext,
        chunkCount: chunks.length,
        chunkIndexMap,
    };
}
