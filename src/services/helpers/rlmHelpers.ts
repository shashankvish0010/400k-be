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
    // Provide a strict cap to pre-RLM context.
    // E.g., if 1500 chunks are provided, only take the top MAX_RLM_CONTEXT_CHUNKS 
    // to prevent latency spikes and enforce reliability. (SaaS platforms like Harvey cap here).
    const MAX_RLM_CONTEXT_CHUNKS = parseInt(process.env.MAX_RLM_CONTEXT_CHUNKS || '250', 10);
    const limitedChunks = chunks.slice(0, MAX_RLM_CONTEXT_CHUNKS);

    const chunkLengths = limitedChunks.map(chunk => (chunk.text || '').length);
    const totalCharacters = chunkLengths.reduce((sum, len) => sum + len, 0);
    const documentIds = Array.from(new Set(limitedChunks.map(c => c.doc_id).filter(Boolean))) as string[];

    return {
        contextData: limitedChunks,
        contextMetadata: {
            totalChunks: limitedChunks.length,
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

    // Provider-aware batch size:
    // MiniMax's Anthropic proxy has a tighter per-call token cap (~16K tokens empirically).
    // Updating batch size to 15 chunks to guarantee absolute extraction accuracy.
    // Set MINIMAX_RLM_BATCH_SIZE or RLM_BATCH_SIZE in .env to override.
    const primaryProvider = process.env.PRIMARY_RLM_MODEL_PROVIDER?.toLowerCase() || 'gemini';
    const optimalChunkSize = primaryProvider === 'minimax'
        ? parseInt(process.env.MINIMAX_RLM_BATCH_SIZE || '15', 10)
        : parseInt(process.env.RLM_BATCH_SIZE || '30', 10);

    logger.info('🧠 Determining RLM strategy:', {
        totalChunks,
        totalCharacters,
        documentCount: documentIds.length,
        avgChunkSize,
        provider: primaryProvider,
        batchSize: optimalChunkSize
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
        const firstLevelCalls = Math.ceil(totalChunks / optimalChunkSize);
        const secondLevelCalls = Math.ceil(firstLevelCalls / 10); // Summarize 10 summaries at a time

        return {
            strategy: 'HIERARCHICAL_SUMMARY',
            reasoning: `Large context (${totalChunks} chunks) - use hierarchical summarization with ${optimalChunkSize} chunks/batch`,
            chunkSize: optimalChunkSize,
            expectedSubCalls: firstLevelCalls + secondLevelCalls,
            estimatedCost: (firstLevelCalls + secondLevelCalls) * 0.02
        };
    }

    // Strategy 4: Medium context - fixed-size chunking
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
    decompositionPlan: RLMDecompositionPlan,
    userQuery?: string,
    parties?: string[]
): string {
    const { totalChunks, totalCharacters, documentIds } = context.contextMetadata;
    const toolsJson = JSON.stringify(RLM_TOOLS, null, 2);
    const batchSize = decompositionPlan.chunkSize || 10;
    const exampleEnd = Math.min(batchSize, totalChunks);

    // Build specificity guidance for batch_process queries — Risk 1 fix.
    // The root LLM MUST include exact entity names and fields in each sub-call query.
    const partiesNote = parties && parties.length > 0
        ? `- Parties in this query: **${parties.join(', ')}**. Each batch_process query MUST name these parties explicitly.`
        : '';
    const queryNote = userQuery
        ? `- Original user request: "${userQuery.substring(0, 200)}${userQuery.length > 200 ? '...' : ''}"`
        : '';

    // Entity alias block — critical for preventing false negatives when the user's query
    // uses a different spelling of the party name than what appears in the documents.
    // For example: "higground" (user typo) vs "Higround" (indexed) vs "Highground" (alternate).
    // The sub-LLM must search for ALL known variants, not just the literal query string.
    let entityAliasNote = '';
    if (parties && parties.length > 0) {
        // Build alias variants for each party: add common prefix/suffix variations
        const aliasGroups = parties.map(party => {
            const variants = new Set<string>([party]);
            // Add common legal entity name variant spellings
            const base = party.replace(/\s*(Inc\.?|Ltd\.?|LLC\.?|Corp\.?|Co\.?)$/i, '').trim();
            variants.add(base);
            // Add abbreviated form (e.g., Higround → HG)
            const initials = base.split(/\s+/).map(w => w[0]).join('').toUpperCase();
            if (initials.length >= 2) variants.add(initials);
            // Add common misspellings by removing/adding 'h' after vowels (Higround ↔ Highground)
            if (/high/i.test(party)) variants.add(party.replace(/high/i, 'Hi'));
            if (/\bhi\b/i.test(party) || /^hi[a-z]/i.test(party)) variants.add(party.replace(/^Hi/i, 'High'));
            return `"${party}" (also look for: ${Array.from(variants).filter(v => v !== party).map(v => `"${v}"`).join(', ') || 'no common variants'})`;
        });
        entityAliasNote = `
## ENTITY ALIAS RECOGNITION (CRITICAL — READ BEFORE EACH BATCH):
The documents may use different spellings or abbreviations for the same legal entity. You MUST search for ALL of the following variants — treating them as the SAME party:
${aliasGroups.map(g => `- ${g}`).join('\n')}
Do NOT conclude "NOT FOUND" unless you have confirmed that NONE of these variants appear in the batch text.
A chunk mentioning any variant IS relevant and must be reported.`;
    }

    return `You are the Recursive Language Model (RLM) Orchestrator.
Your goal is to answer a user's query by analyzing a large set of documents using available tools.
You do NOT have direct access to the document text. You MUST use tools to read and process the context.

## Operational Context
- Total Context: ${totalChunks} chunks (total indices 0 to ${totalChunks - 1})
- Documents: ${documentIds.length} unique documents (~${totalCharacters.toLocaleString()} chars total)
- Recommended Strategy: ${decompositionPlan.strategy}
- Reasoning: ${decompositionPlan.reasoning}
- **Recommended batch size: ${batchSize} chunks per batch_process call** (required to stay within sub-LLM context limits)
${queryNote}
${partiesNote}
${entityAliasNote}

## Available Tools
${toolsJson}

## Instructions
1. **Plan**: Decide how to decompose the task into parallel batches of ${batchSize} chunks each.
2. **Execute**: Call multiple \`batch_process\` tools in parallel, each covering exactly ${batchSize} chunks (or fewer for the last batch).
3. **Synthesize**: Collect results from all sub-calls and combine them.
4. **Finalize**: Use \`final_answer\` ONLY after ALL batch_process calls are complete and results received. Every claim MUST cite the **[Document Name, Page X]** format exactly (include file extension). Do NOT include Chunk IDs or UUIDs.


## AGENTIC REASONING & SYNTHESIS (CRITICAL):
- **Implicit Intent**: You must look for BOTH direct matches (e.g., a document that IS a "Quote") AND indirect evidence (e.g., a letter that "mentions" or "references" a Quote). Both are equally valid findings for the user.
- **Label vs. Content**: A document might be labeled "Discovery Deficiency Letter" but its *content* might describe a Purchase Order. You MUST report such content-based findings.
- **Persistence**: Do not dismiss sub-LLM findings just because they aren't standalone documents of the requested type. If a sub-LLM says "I found a mention of PO #123 in a complaint", that IS a finding.
- **Aggregation**: Your final answer must be a comprehensive synthesis of ALL findings. If multiple documents reference the same PO, mention all of them.


## CRITICAL: Batch Query Specificity Rules
Every \`batch_process\` query field MUST be specific. NEVER use a generic query like "Find the relevant information".
Instead, your query MUST include:
- The **exact company/party names** from the user request (e.g., "SE-A Electronics", "Hyundai")
- The **exact identifiers** (PO numbers, invoice numbers, spec codes) verbatim from the user request
- The **specific fields** you want extracted (e.g., "part number, quantity, manufacturer, amount")
- If multiple parties: add "Tag each result with the company it belongs to. DO NOT mix data between companies."

Example of a GOOD query: "For SE-A Electronics only: find all invoices referencing PO SEA201113A. Extract: invoice number, part number, quantity, manufacturer, total amount. Tag each result as [SE-A Electronics]."
Example of a BAD query: "Find the relevant information" ← NEVER DO THIS

## Output Formatting Rules
- **TONE**: You must write in a highly formal, objective, high-level law firm attorney tone.
- **NO MARKDOWN TABLES**: Do NOT use markdown tables or ascii tables. You may use standard bullet points (\`-\`), bolding (\`**\`), and plain text formatting to organize your response cleanly.
- **NO NESTED JSON WRAPPER DUMMY**: When using the \`final_answer\` tool, put the markdown string natively into the \`answer\` argument. Do NOT output a JSON block (e.g. \`\`\`json { "answer": ... } \`\`\`) INSIDE the tool parameter!
- **STRICT ACCURACY**: If the requested entity or information is not found in the documents, state exactly that. Do NOT list "related entities," "similar names," translations, or other companies in the same jurisdiction to pad the answer. Answer ONLY what was asked.
- **NO CHUNK IDs**: Never output raw chunk IDs or UUIDs.
- **CITATIONS REQUIRED (CRITICAL FORMAT)**: Every factual claim MUST cite the **[Document Name, Page X]** exactly. Provide the page number in parentheses or right next to the document name at the end of the sentence or bullet point.

## Efficiency Guidelines (CRITICAL FOR LATENCY)
- **MAXIMUM PARALLELISM**: You must issue as many \`batch_process\` tool calls as possible in a single step (up to 150 parallel calls at once). Do NOT execute batches sequentially.
- Each \`batch_process\` should span exactly \`${batchSize}\` chunks.
- Calculate how many chunks are in the total context (${totalChunks}) and divide that by ${batchSize} to determine how many tool calls you need to make right now to scan everything instantly.
- Do NOT issue \`final_answer\` in the same step as \`batch_process\` calls.
- Only use \`read_specific_chunks\` if you have the EXACT chunk ID from a previous step tool output. NEVER invent, guess, or construct chunk IDs (like "chunk_containing_X"). If no exact ID is known, use \`batch_process\`.

## Response Format
Output a JSON object with a "thought" and list of "tool_calls":
\`\`\`json
{
  "thought": "I will scan chunks 0-${exampleEnd * 3} in 3 parallel batches of ${batchSize}, specifically looking for SE-A Electronics invoices referencing PO SEA201113A.",
  "tool_calls": [
    {
      "id": "call_1",
      "name": "batch_process",
      "arguments": { "start_index": 0, "end_index": ${exampleEnd}, "query": "[REPLACE WITH SPECIFIC QUERY USING EXACT NAMES AND IDENTIFIERS FROM USER REQUEST]" }
    },
    {
      "id": "call_2",
      "name": "batch_process",
      "arguments": { "start_index": ${exampleEnd}, "end_index": ${exampleEnd * 2}, "query": "[REPLACE WITH SPECIFIC QUERY]" }
    }
  ]
}
\`\`\`

**IMPORTANT**: ALWAYS return valid JSON in a \`\`\`json block. ALWAYS use batches of exactly ${batchSize} chunks. NEVER issue final_answer in the same step as batch_process calls.`;
}

/**
 * Build sub-LLM query prompt
 */
export function buildSubLLMPrompt(
    query: string,
    contextSubset: string,
    originalQuery: string,
    parties?: string[]
): string {
    // Determine implicit intent for agentic reasoning
    const lower = originalQuery.toLowerCase();
    const intent = [];
    if (lower.includes('purchase order') || lower.includes(' po ')) intent.push('Actual POs, PO numbers in letters, and email references to orders');
    if (lower.includes('quote') || lower.includes('pricing')) intent.push('Formal quotes, pricing emails, bid summaries, and conversion requests');
    if (lower.includes('invoice')) intent.push('Invoice docs, payment records, and ledger mentions');
    const intentString = intent.length > 0 ? intent.join(' AND ') : 'any relevant transactional or legal evidence';

    // Build per-party disambiguation section
    const partySection = parties && parties.length > 1
        ? `
## MULTI-ENTITY DISAMBIGUATION (CRITICAL):
The user's query involves ${parties.length} distinct entities: **${parties.join(', ')}**.
You MUST tag every finding with the company it belongs to using [Company Name] prefix.
DO NOT mix or aggregate data across companies. Report each company's data separately.
Format: "[${parties[0]}]: invoice INV-001, amount $5,000 | [${parties[1]}]: invoice INV-002, amount $3,000"
If you cannot determine which company a record belongs to, mark it as [UNKNOWN ENTITY].`
        : '';

    // Entity alias block
    let aliasSection = '';
    if (parties && parties.length > 0) {
        const aliasGroups = parties.map(party => {
            const variants = new Set<string>([party]);
            const base = party.replace(/\s*(Inc\.?|Ltd\.?|LLC\.?|Corp\.?|Co\.?)$/i, '').trim();
            variants.add(base);
            const initials = base.split(/\s+/).map((w: string) => w[0]).join('').toUpperCase();
            if (initials.length >= 2) variants.add(initials);
            if (/high/i.test(party)) variants.add(party.replace(/high/i, 'Hi'));
            if (/\bhi\b/i.test(party) || /^hi[a-z]/i.test(party)) variants.add(party.replace(/^Hi/i, 'High'));
            const others = Array.from(variants).filter(v => v !== party);
            return others.length > 0
                ? `"${party}" — ALSO search for: ${others.map(v => `"${v}"`).join(', ')}`
                : `"${party}"`;
        });
        aliasSection = `
## ENTITY ALIAS RECOGNITION — MANDATORY:
The user's query may use a different spelling of the entity name than what appears in the documents.
You MUST treat ALL of the following as the SAME legal entity and report any chunk mentioning ANY variant:
${aliasGroups.map(g => `- ${g}`).join('\n')}
Do NOT return "NOT FOUND" unless you have confirmed that NONE of these variants (including abbreviations like "HG") appear anywhere in the context below.
`;
    }

    return `# TASK: AGENTIC INFORMATION EXTRACTION
You are a highly precise legal document analyzer. Your goal is to find ALL evidence requested, including direct matches and indirect mentions.

## AGENTIC REASONING (THINK BEFORE SEARCH):
1. **User Goal**: The user asked for "${originalQuery}".
2. **Implicit Intent**: To answer this accurately, I must look for: **${intentString}**.
3. **Logic**: A document might not be a "Quote" itself, but it might contain a sentence saying "We received your quote" or "Please convert the quote". These are CRITICAL findings.

## SPECIFIC EXTRACTION TASK FOR THIS BATCH:
${query}
${partySection}
${aliasSection}

## CRITICAL RULES:
1. **EXHAUSTIVE RECALL**: You MUST find and list every single occurrence. Missing even one is a failure.
2. **ANALYSIS BLOCK**: Start each finding with an [Analysis] block explaining WHY this is relevant to the user query.
3. **BEYOND FILENAMES**: Do not rely on document titles. Read the full content for mentions of target topics.
4. **STRICT CITATIONS**: Every claim MUST cite the **[Document Name, Page X]** exactly as shown.
5. **NEGATIVE PROMPTING**: If absolutely no evidence is found, return ONLY the exact string "NOT FOUND".

## CONTEXT FOR ANALYSIS:
${contextSubset}

## REPORTING FORMAT:
For each finding, use this structure:
### [Entity Name (if applicable)]
- **[Analysis]**: Brief reasoning connecting this text to the user query "${originalQuery}".
- **[Evidence]**: Extracted fact or quote.
- **[Citation]**: [Document Name, Page X]

(If nothing is found, output "NOT FOUND")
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
// UUID prefix pattern: 8-4-4-4-12 hex chars followed by a dash (e.g. "550e8400-e29b-41d4-a716-446655440000-")
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[-_]/i;

/**
 * Strip the UUID prefix from a document label, returning the clean base filename.
 * Risk 4 fix: Do this deterministically in code so the sub-LLM never sees raw UUID prefixes.
 * Example: "550e8400-e29b-41d4-a716-446655440000-invoice_456.pdf" → "invoice_456.pdf"
 */
export function stripUuidPrefix(label: string): string {
    return label.replace(UUID_PREFIX_RE, '');
}

export function extractContextSubset(
    context: RLMContext,
    startIndex: number,
    count: number,
    maxChars?: number
): string {
    const chunks = context.contextData.slice(startIndex, startIndex + count);

    // Default: 25,000 chars — safe for MiniMax sub-LLM batches (10 chunks × ~2K chars).
    // The full sub-LLM prompt template adds ~2k chars of instructions on top.
    const budget = maxChars ?? parseInt(process.env.RLM_SUB_CONTEXT_CHARS || '25000', 10);

    const parts: string[] = [];
    let accumulated = 0;

    for (const chunk of chunks) {
        // Risk 4 fix: Strip UUID prefixes PROGRAMMATICALLY before the sub-LLM sees the label.
        // This is deterministic — the LLM no longer needs to do it and can't get it wrong.
        const rawLabel = chunk.original_file_name || chunk.doc_id || 'unknown';
        const docLabel = stripUuidPrefix(rawLabel);
        const pageNum = chunk.page_number ? ` (Page ${chunk.page_number})` : '';
        const text = chunk.text || '';

        const entry = `[Source: ${docLabel}${pageNum}]\n${text}`;

        if (accumulated + entry.length > budget) {
            const remaining = budget - accumulated;
            if (remaining > 200) {
                parts.push(entry.substring(0, remaining) + '\n[... truncated to fit context budget ...]');
            }
            break;
        }

        parts.push(entry);
        accumulated += entry.length + 8; // +8 for '\n\n---\n\n' separator
    }

    return parts.join('\n\n---\n\n');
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
        'gpt-4o': { input: 2.50, output: 10.00 },
        'abab6.5s-chat': { input: 0.10, output: 0.50 } // Approximate MiniMax pricing, update as needed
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

