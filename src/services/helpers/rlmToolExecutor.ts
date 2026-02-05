/**
 * RLM Tool Executor Service
 * 
 * Safely executes structured tools for the RLM architecture.
 * Replaces the risky "fake REPL" approach with deterministic TypeScript logic.
 */

import { RLMContext, RLMToolCall, ToolExecutionResult, SubLLMCall, SubLLMResponse } from '../../types/rlmTypes';
import { extractContextSubset } from './rlmHelpers';
import logger from '../../utils/logger';

/**
 * Definition of available tools
 */
export const RLM_TOOLS = [
    {
        name: 'batch_process',
        description: 'Process a range of context chunks with a specific query. Use this to scan the documents.',
        parameters: {
            type: 'object',
            properties: {
                start_index: { type: 'number', description: 'Start index of chunks (0-based)' },
                end_index: { type: 'number', description: 'End index of chunks (exclusive)' },
                query: { type: 'string', description: 'The question to ask about these chunks' }
            },
            required: ['start_index', 'end_index', 'query']
        }
    },
    {
        name: 'read_specific_chunks',
        description: 'Read detailed content of specific chunk IDs found in previous steps.',
        parameters: {
            type: 'object',
            properties: {
                chunk_ids: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'List of specific chunk IDs to read'
                },
                query: { type: 'string', description: 'What to look for in these specific chunks' }
            },
            required: ['chunk_ids', 'query']
        }
    },
    {
        name: 'final_answer',
        description: 'Provide the final comprehensive answer to the user.',
        parameters: {
            type: 'object',
            properties: {
                answer: { type: 'string', description: 'The complete final answer' }
            },
            required: ['answer']
        }
    }
];

/**
 * Execute a list of tool calls
 */
export async function executeToolCalls(
    toolCalls: RLMToolCall[],
    context: RLMContext,
    llmQueryHandler: (call: SubLLMCall) => Promise<SubLLMResponse>
): Promise<ToolExecutionResult[]> {
    // ✅ OPTIMIZATION: Execute multiple tool calls in parallel for faster RLM performance
    // This allows processing multiple document batches simultaneously.
    return Promise.all(toolCalls.map(async (call) => {
        try {
            logger.info(`🔨 Executing tool: ${call.name}`, call.arguments);
            return await executeSingleTool(call, context, llmQueryHandler);
        } catch (error) {
            logger.error(`❌ Tool execution failed: ${call.name}`, error);
            return {
                toolCallId: call.id,
                output: 'Error executing tool',
                error: error instanceof Error ? error.message : String(error)
            };
        }
    }));
}

/**
 * Execute a single tool
 */
async function executeSingleTool(
    call: RLMToolCall,
    context: RLMContext,
    llmQueryHandler: (call: SubLLMCall) => Promise<SubLLMResponse>
): Promise<ToolExecutionResult> {
    const { name, arguments: args } = call;

    switch (name) {
        case 'batch_process':
            return await handleBatchProcess(call.id, args, context, llmQueryHandler);

        case 'read_specific_chunks':
            return await handleReadSpecificChunks(call.id, args, context, llmQueryHandler);

        case 'final_answer':
            return {
                toolCallId: call.id,
                output: args.answer,
                metadata: { isFinal: true }
            };

        default:
            return {
                toolCallId: call.id,
                output: `Unknown tool: ${name}`,
                error: `Tool ${name} is not defined`
            };
    }
}

/**
 * Handle 'batch_process' tool
 * Allows the LLM to run a query over a "slice" of the context.
 */
async function handleBatchProcess(
    id: string,
    args: any,
    context: RLMContext,
    llmQueryHandler: (call: SubLLMCall) => Promise<SubLLMResponse>
): Promise<ToolExecutionResult> {
    const startIndex = Number(args.start_index);
    const endIndex = Number(args.end_index);
    const query = String(args.query);

    if (isNaN(startIndex) || isNaN(endIndex)) {
        throw new Error('Invalid start/end indices');
    }

    // Safety bounds
    const actualStart = Math.max(0, startIndex);
    const actualEnd = Math.min(context.contextData.length, endIndex);

    if (actualStart >= actualEnd) {
        return {
            toolCallId: id,
            output: 'No chunks in range'
        };
    }

    // Get the subset of text
    const contextSubset = extractContextSubset(context, actualStart, actualEnd - actualStart);

    // Call Sub-LLM
    const response = await llmQueryHandler({
        query,
        context: contextSubset,
        model: 'gpt-5-nano', // Optimized for speed and cost
        maxTokens: 60000,
        temperature: 0.0 // Strict extraction
    });

    // Track used chunks
    for (let i = actualStart; i < actualEnd; i++) {
        const chunk = context.contextData[i];
        if (chunk.chunk_id) {
            context.usedChunkIds.add(chunk.chunk_id);
        }
    }

    return {
        toolCallId: id,
        output: response.response,
        metadata: {
            chunksProcessed: actualEnd - actualStart,
            tokens: response.tokensUsed
        }
    };
}

/**
 * Handle 'read_specific_chunks' tool
 * Allows lookup by specific chunk IDs (if the LLM determined them from metadata or previous steps).
 */
async function handleReadSpecificChunks(
    id: string,
    args: any,
    context: RLMContext,
    llmQueryHandler: (call: SubLLMCall) => Promise<SubLLMResponse>
): Promise<ToolExecutionResult> {
    const chunkIds = Array.isArray(args.chunk_ids) ? args.chunk_ids : [];
    const query = String(args.query);

    if (chunkIds.length === 0) {
        return { toolCallId: id, output: 'No chunk IDs provided' };
    }

    // Find the chunks
    const targetChunks = context.contextData.filter(c => c.chunk_id && chunkIds.includes(c.chunk_id));

    if (targetChunks.length === 0) {
        return { toolCallId: id, output: 'No matching chunks found in context' };
    }

    // Mark as used
    targetChunks.forEach(c => context.usedChunkIds.add(c.chunk_id!));

    // Format text
    const contextText = targetChunks.map(c =>
        `--- CHUNK [ID: ${c.chunk_id}] [DOC: ${c.doc_id}] ---\n${c.text}`
    ).join('\n\n');

    // Call Sub-LLM
    const response = await llmQueryHandler({
        query,
        context: contextText,
        model: 'gpt-5-nano',
        maxTokens: 60000,
        temperature: 0.0
    });

    return {
        toolCallId: id,
        output: response.response,
        metadata: {
            chunksCount: targetChunks.length,
            tokens: response.tokensUsed
        }
    };
}
