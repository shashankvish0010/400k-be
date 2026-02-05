/**
 * RLM Helper Functions
 * 
 * Utility functions for Recursive Language Model (RLM) implementation
 * Follows DRY principles and separation of concerns
 */

import { SearchResult } from '../searchService';
import { RLMContext, RLMStrategy, RLMDecompositionPlan, RLMToolCall } from '../../types/rlmTypes';
import { RLM_TOOLS } from './rlmToolExecutor';
import logger from '../../utils/logger';

/**
 * Initialize RLM context from search results
 */
export function initializeRLMContext(
    chunks: SearchResult[],
    sessionId: string
): RLMContext {
    const chunkLengths = chunks.map(chunk => (chunk.text || '').length);
    const totalCharacters = chunkLengths.reduce((sum, len) => sum + len, 0);
    const documentIds = Array.from(new Set(chunks.map(c => c.doc_id).filter(Boolean))) as string[];

    return {
        contextData: chunks,
        contextMetadata: {
            totalChunks: chunks.length,
            totalCharacters,
            chunkLengths,
            documentIds
        },
        memory: new Map(),
        executionHistory: [],
        iteration: 0,
        sessionId,
        usedChunkIds: new Set<string>()
    };
}

/**
 * Determine optimal RLM strategy based on context characteristics
 */
export function determineRLMStrategy(
    context: RLMContext,
    userQuery: string
): RLMDecompositionPlan {
    const { totalChunks, totalCharacters, documentIds } = context.contextMetadata;
    const avgChunkSize = totalCharacters / totalChunks;

    logger.info('🧠 Determining RLM strategy:', {
        totalChunks,
        totalCharacters,
        documentCount: documentIds.length,
        avgChunkSize
    });

    // Strategy 1: Small context - process in few sub-calls
    if (totalChunks <= 20) {
        return {
            strategy: 'CHUNK_BY_SIZE',
            reasoning: 'Small context (≤20 chunks) - process in 2-3 sub-LLM calls',
            chunkSize: Math.ceil(totalChunks / 3),
            expectedSubCalls: 3,
            estimatedCost: 0.05
        };
    }

    // Strategy 2: Document-based chunking (if few documents with many chunks each)
    const chunksPerDoc = totalChunks / documentIds.length;
    if (documentIds.length <= 10 && chunksPerDoc >= 10) {
        return {
            strategy: 'CHUNK_BY_DOCUMENT',
            reasoning: `Few documents (${documentIds.length}) with many chunks each - process by document`,
            expectedSubCalls: documentIds.length,
            estimatedCost: documentIds.length * 0.02
        };
    }

    // Strategy 3: Large context - hierarchical summary approach
    if (totalChunks > 500) {
        const firstLevelCalls = Math.ceil(totalChunks / 30); // 30 chunks per sub-call
        const secondLevelCalls = Math.ceil(firstLevelCalls / 10); // Summarize 10 summaries at a time

        return {
            strategy: 'HIERARCHICAL_SUMMARY',
            reasoning: `Large context (${totalChunks} chunks) - use hierarchical summarization`,
            chunkSize: 30,
            expectedSubCalls: firstLevelCalls + secondLevelCalls,
            estimatedCost: (firstLevelCalls + secondLevelCalls) * 0.02
        };
    }

    // Strategy 4: Medium context - fixed-size chunking
    const optimalChunkSize = 30; // 30 chunks per sub-call (Sweet spot for recall)
    const expectedCalls = Math.ceil(totalChunks / optimalChunkSize);

    return {
        strategy: 'CHUNK_BY_SIZE',
        reasoning: `Medium context (${totalChunks} chunks) - split into ${expectedCalls} batches of ~${optimalChunkSize} chunks`,
        chunkSize: optimalChunkSize,
        expectedSubCalls: expectedCalls,
        estimatedCost: expectedCalls * 0.02
    };
}

/**
 * Build System Prompt for Tool-Use RLM
 */
export function buildRLMSystemPrompt(
    context: RLMContext,
    decompositionPlan: RLMDecompositionPlan
): string {
    const { totalChunks, totalCharacters, documentIds } = context.contextMetadata;
    const toolsJson = JSON.stringify(RLM_TOOLS, null, 2);

    return `You are the Recursive Language Model (RLM) Orchestrator.
Your goal is to answer a user's query by analyzing a large set of documents using available tools.
You do NOT have direct access to the document text. You MUST use tools to read and process the context.

## Operational Context
- Total Context: ${totalChunks} chunks (${totalCharacters.toLocaleString()} chars)
- Documents: ${documentIds.length} unique documents
- Recommended Strategy: ${decompositionPlan.strategy}
- Reasoning: ${decompositionPlan.reasoning}

## Available Tools
${toolsJson}

## Instructions
4. **Finalize**: When you have enough information, use \`final_answer\`. Every claim in your final answer MUST be backed by a numeric citation providing the **[Document Name]** (with file extension) from which the information was extracted. Do NOT include Chunk IDs or UUIDs in the final answer.

## Output Formatting Rules
- **CLEAN OUTPUT**: Your response should be professional and easy to read.
- **AVOID EXCESSIVE SYMBOLS**: Do NOT use unnecessary bolding (**), italics (_ or *), or multiple levels of headers (###) unless strictly necessary for structure.
- **NO CHUNK IDs**: Provide only the document name as a citation.
- **PROFESSIONAL TONE**: Use clear, concise language suitable for legal/business contexts.

## Efficiency Guidelines
- **Parallelism is Priority**: Do NOT process batches sequentially if they can be done together.
- You should usually plan multiple parallel \`batch_process\` calls in a single step (e.g., 5-10 batches) to cover a large range of chunks quickly.
- Only use \`read_specific_chunks\` for deep verification of suspicious data points.

## Response Format
You must output a JSON object with a "thought" and a list of "tool_calls".
Example:
\`\`\`json
{
  "thought": "I need to scan the first 30 chunks to see if they contain the relevant clause.",
  "tool_calls": [
    {
      "id": "call_1",
      "name": "batch_process",
      "arguments": {
        "start_index": 0,
        "end_index": 30,
        "query": "Find liability clauses"
      }
    }
  ]
}
\`\`\`

**IMPORTANT**: ALWAYS return valid JSON inside a \`\`\`json block.`;
}

/**
 * Build sub-LLM query prompt
 */
export function buildSubLLMPrompt(
    query: string,
    contextSubset: string,
    originalQuery: string
): string {
    return `# TASK: EXHAUSTIVE INFORMATION EXTRACTION
You are a highly precise legal/logistics document analyzer. Your task is to extract EVERY occurrence of the information requested in the query below.

## CRITICAL RULES:
1. **EXHAUSTIVE RECALL**: You MUST find and list every single occurrence. Missing even one occurrence is a CRITICAL FAILURE.
2. **ANALYTICAL INFERENCE**: If a value (like Quantity) is not explicitly labeled but can be mathematically derived (e.g., Total / Unit Price), you MUST calculate it and note "[Calculated]".
3. **NO CHUNK IDs**: Always use the **Document Name** (e.g., 'invoice_123.pdf') provided in the source metadata. Never use internal database IDs.
4. **STRICT FORMATTING**: Use a clear bulleted list for each occurrence.

## USER QUERY:
${query}

## CONTEXT FOR ANALYSIS:
${contextSubset}

## REPORTING INSTRUCTIONS:
1. **DEDUPLICATION**: Several documents may have UUID prefixes (e.g., 'uuid-...-filename.pdf'). You MUST ignore the prefix and report based on the base filename. Do NOT list the same transaction multiple times just because it appears in different 'doc_id' metadata.
2. **FORMATTING**: Use a clear bulleted list. If multiple occurrences exist in the same document, list them clearly as Occurrence 1, 2, etc.
3. **NOT FOUND**: If no info is present, return ONLY the exact string "NOT FOUND".
4. **NO CONVERSATION**: Do NOT chat. Just report findings. 
`;
}

/**
 * Parse Tool Calls from LLM response
 */
export function parseToolCalls(response: string): { thought: string; toolCalls: RLMToolCall[] } {
    try {
        // Extract JSON block
        const jsonMatch = response.match(/```json\n([\s\S]*?)\n```/) || response.match(/{[\s\S]*}/);

        if (!jsonMatch) {
            logger.warn('⚠️ No JSON block found in response');
            return { thought: 'Failed to parse', toolCalls: [] };
        }

        const jsonStr = jsonMatch[1] || jsonMatch[0];
        const parsed = JSON.parse(jsonStr);

        return {
            thought: parsed.thought || '',
            toolCalls: Array.isArray(parsed.tool_calls) ? parsed.tool_calls : []
        };
    } catch (error) {
        logger.error('❌ Failed to parse tool calls:', error);
        return { thought: 'Error parsing JSON', toolCalls: [] };
    }
}

/**
 * Extract context subset for sub-LLM call
 */
export function extractContextSubset(
    context: RLMContext,
    startIndex: number,
    count: number
): string {
    const chunks = context.contextData.slice(startIndex, startIndex + count);

    return chunks.map((chunk, idx) => {
        const docLabel = chunk.original_file_name || chunk.doc_id || 'unknown';
        const pageNum = chunk.page_number ? ` (Page ${chunk.page_number})` : '';
        const text = chunk.text || '';

        return `[Source: ${docLabel}${pageNum}]\n${text}`;
    }).join('\n\n---\n\n');
}

/**
 * Calculate cost for RLM execution (Gemini Pricing)
 */
export function calculateRLMCost(
    rootTokens: { input: number; output: number },
    subTokens: { input: number; output: number },
    rootModel: string,
    subModel: string
): { rootLLMCost: number; subLLMCost: number; totalCost: number } {
    // Current Gemini Pricing (approximate, per 1M tokens)
    const pricing: Record<string, { input: number; output: number }> = {
        'gemini-2.0-flash-thinking': { input: 0.10, output: 0.40 },
        'gemini-2.0-flash': { input: 0.10, output: 0.40 },
        'gpt-5.1': { input: 2.50, output: 10.00 },
        'gpt-5.2': { input: 1.75, output: 14.00 },
        'gpt-5-mini': { input: 0.25, output: 2.00 }, // $0.25 / $2.00
        'gpt-5-nano': { input: 0.05, output: 0.40 }, // $0.05 / $0.40 (Very cheap)
        'gpt-4o': { input: 2.50, output: 10.00 }
    };

    const rootPricing = pricing[rootModel] || pricing['gemini-2.0-flash-thinking'];
    const subPricing = pricing[subModel] || pricing['gemini-2.0-flash'];

    const rootLLMCost =
        (rootTokens.input / 1_000_000) * rootPricing.input +
        (rootTokens.output / 1_000_000) * rootPricing.output;

    const subLLMCost =
        (subTokens.input / 1_000_000) * subPricing.input +
        (subTokens.output / 1_000_000) * subPricing.output;

    return {
        rootLLMCost,
        subLLMCost,
        totalCost: rootLLMCost + subLLMCost
    };
}

/**
 * Validate RLM configuration
 */
export function validateRLMConfig(config: any): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!config.rootModel) {
        errors.push('rootModel is required');
    }

    if (!config.subModel) {
        errors.push('subModel is required');
    }

    if (config.maxIterations && config.maxIterations < 1) {
        errors.push('maxIterations must be >= 1');
    }

    return {
        valid: errors.length === 0,
        errors
    };
}

