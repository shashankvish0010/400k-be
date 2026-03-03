/**
 * CRAG Gatekeeper Service (Phase 4 — New RAG Pipeline)
 *
 * Corrective RAG (CRAG) replaces the 5-25 parallel Master-Slave LLM calls
 * with a single efficient call. A MiniMax model acts as a binary YES/NO
 * relevance classifier for each Markdown chunk block.
 *
 * Why this is better than Master-Slave:
 * - Slaves "generate" (hallucination risk) — CRAG "classifies" (binary, grounded)
 * - 1 LLM call vs 5-25 parallel calls → ~80% cost reduction
 * - NO new text is generated — only kept/dropped decisions
 * - The Root model then receives ONLY verified chunks, reducing hallucination risk
 *
 * Routing:
 * - Normal queries → CRAG Gatekeeper (1 call)
 * - isExhaustive === true → Master-Slave preserved (existing path)
 *
 * Fallback: If fewer than MIN_VERIFIED_CHUNKS pass, the top-scored
 * chunks are added back to guarantee a minimum viable response.
 */

import logger from '../utils/logger';
import { SearchResult } from './searchService';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface CRAGResult {
    /** Chunks that passed the YES gate */
    verifiedChunks: SearchResult[];
    /** Chunks that were rejected as NO */
    rejectedChunks: SearchResult[];
    /** Ratio of verified to total (0-1) */
    verificationRatio: number;
    /** Whether fallback was triggered (fewer than MIN verified) */
    fallbackTriggered: boolean;
}

export interface CRAGOptions {
    /** Minimum verified chunks before fallback kicks in (default: 5) */
    minVerifiedChunks?: number;
    /** MiniMax model to use (default: abab6.5s-chat) */
    model?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_MIN_VERIFIED = 5;
const MINIMAX_API_KEY = process.env.MINIMAX_API_KEY || '';
const MINIMAX_BASE_URL = process.env.MINIMAX_BASE_URL || 'https://api.minimax.io';
const MINIMAX_GROUP_ID = process.env.MINIMAX_GROUP_ID || '';

// ─────────────────────────────────────────────────────────────────────────────
// CRAG Prompt
// ─────────────────────────────────────────────────────────────────────────────

function buildCRAGSystemPrompt(userQuery: string): string {
    return `You are a strict legal document relevance classifier.

You will receive a series of numbered document chunk blocks, each in Markdown format.
For each chunk, output ONLY "YES" or "NO" on a separate line — one line per chunk, in order.

YES = The chunk contains specific factual evidence, legal reasoning, or data that DIRECTLY helps answer the question: "${userQuery}"
NO = The chunk is boilerplate text, a table of contents entry, a cover page, a signature block, or only tangentially related.

Rules:
- Output exactly ONE word per chunk: either YES or NO
- Do NOT add any other text, explanation, or punctuation
- Do NOT skip any chunk — output one line for every chunk provided
- If you are unsure, output NO`;
}

function buildCRAGUserMessage(markdownContext: string, chunkCount: number): string {
    return `Question: ${markdownContext}\n\nAbove are ${chunkCount} document chunk blocks numbered by their ### headers. Output YES or NO for each, one per line.`;
}

// ─────────────────────────────────────────────────────────────────────────────
// MiniMax call (uses Anthropic-compatible endpoint)
// ─────────────────────────────────────────────────────────────────────────────

async function callMiniMaxCRAG(systemPrompt: string, userMessage: string): Promise<string> {
    // MiniMax via Anthropic-compatible API
    const url = `${MINIMAX_BASE_URL}/anthropic/v1/messages`;
    const body = {
        model: 'abab6.5s-chat',
        max_tokens: 4096,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
    };

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-api-key': MINIMAX_API_KEY,
        'anthropic-version': '2023-06-01',
    };

    if (MINIMAX_GROUP_ID) {
        headers['GroupId'] = MINIMAX_GROUP_ID;
    }

    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`MiniMax CRAG call failed: ${res.status} — ${errorText}`);
    }

    const data = await res.json();
    // Extract text from Anthropic-format response
    const content = data?.content?.[0]?.text || data?.choices?.[0]?.message?.content || '';
    return content;
}

// ─────────────────────────────────────────────────────────────────────────────
// YES/NO Response Parser
// ─────────────────────────────────────────────────────────────────────────────

function parseYesNoResponse(response: string, expectedCount: number): boolean[] {
    const lines = response
        .split('\n')
        .map(l => l.trim().toUpperCase())
        .filter(l => l === 'YES' || l === 'NO');

    if (lines.length !== expectedCount) {
        logger.warn(`⚠️ CRAG: Expected ${expectedCount} YES/NO lines, got ${lines.length}. Adjusting.`);
        // Pad with NO if short, truncate if long
        while (lines.length < expectedCount) lines.push('NO');
        return lines.slice(0, expectedCount).map(l => l === 'YES');
    }

    return lines.map(l => l === 'YES');
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Runs the CRAG gatekeeper on a Markdown-formatted context.
 *
 * @param chunks - Chunks corresponding to the Markdown blocks (in order)
 * @param userQuery - The original user question
 * @param markdownContext - Formatted Markdown with all chunk blocks
 * @param options - CRAG configuration options
 */
export async function runCRAGGatekeeper(
    chunks: SearchResult[],
    userQuery: string,
    markdownContext: string,
    options: CRAGOptions = {}
): Promise<CRAGResult> {
    const minVerified = options.minVerifiedChunks ?? DEFAULT_MIN_VERIFIED;

    if (chunks.length === 0) {
        return {
            verifiedChunks: [],
            rejectedChunks: [],
            verificationRatio: 0,
            fallbackTriggered: false,
        };
    }

    logger.info('🔍 CRAG Gatekeeper starting...', {
        totalChunks: chunks.length,
        minVerifiedThreshold: minVerified,
        queryPreview: userQuery.substring(0, 100),
    });

    const systemPrompt = buildCRAGSystemPrompt(userQuery);
    const userMessage = buildCRAGUserMessage(markdownContext, chunks.length);

    let rawResponse: string;
    try {
        rawResponse = await callMiniMaxCRAG(systemPrompt, userMessage);
    } catch (error) {
        logger.error('❌ CRAG Gatekeeper LLM call failed, passing all chunks through:', error);
        // Fail-open: pass all chunks through if CRAG fails
        return {
            verifiedChunks: chunks,
            rejectedChunks: [],
            verificationRatio: 1.0,
            fallbackTriggered: true,
        };
    }

    const verdicts = parseYesNoResponse(rawResponse, chunks.length);

    const verifiedChunks: SearchResult[] = [];
    const rejectedChunks: SearchResult[] = [];

    verdicts.forEach((isYes, idx) => {
        if (isYes) {
            verifiedChunks.push(chunks[idx]);
        } else {
            rejectedChunks.push(chunks[idx]);
        }
    });

    let fallbackTriggered = false;

    // Fallback: if too few chunks verified, add top-scored rejected chunks
    if (verifiedChunks.length < minVerified) {
        fallbackTriggered = true;
        logger.warn(`⚠️ CRAG: Only ${verifiedChunks.length} chunks verified (< ${minVerified} minimum). Applying fallback.`);

        // Add top-scored rejected chunks until minimum is met
        const sortedRejected = [...rejectedChunks].sort((a, b) => (b.score || 0) - (a.score || 0));
        const needed = minVerified - verifiedChunks.length;
        const fallbackChunks = sortedRejected.slice(0, needed);
        verifiedChunks.push(...fallbackChunks);

        logger.info(`✅ CRAG fallback: Added ${fallbackChunks.length} top-scored chunks.`);
    }

    const verificationRatio = verifiedChunks.length / chunks.length;

    logger.info('🔍 CRAG Gatekeeper result:', {
        totalChunks: chunks.length,
        verifiedChunks: verifiedChunks.length,
        rejectedChunks: rejectedChunks.length,
        verificationRatio: verificationRatio.toFixed(2),
        fallbackTriggered,
        verifiedDocIds: [...new Set(verifiedChunks.map(c => c.doc_id))].slice(0, 5),
    });

    return {
        verifiedChunks,
        rejectedChunks,
        verificationRatio,
        fallbackTriggered,
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Citation-grounded Root model system prompt
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the citation-grounded system prompt to use with the Root model
 * when CRAG gatekeeper is active.
 */
export function getCRAGRootSystemPrompt(): string {
    return `You are a legal research assistant. You will receive a set of verified legal document chunks in Markdown format.

Each chunk is prefixed with a header like:
### [Document Name] [document-id-here]

Rules you MUST follow:
1. For EVERY factual claim or legal reasoning point you make, you MUST cite the specific Document ID in brackets.
   Example: "...as stated in the purchase agreement [d8456403-8bbc-4522-a19a-fe5117c53517]."
2. If you cannot find evidence for a claim in the provided chunks, explicitly state: "No evidence found in the provided documents."
3. Do NOT hallucinate. Only use information present in the chunk text.
4. Structure your response with clear headings where appropriate.
5. At the end of your response, include a "## Sources" section listing all Document IDs you cited.

Failure to cite sources for EVERY claim is a critical error.`;
}
