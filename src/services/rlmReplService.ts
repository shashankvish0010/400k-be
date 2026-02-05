import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import { PythonBridge } from './helpers/pythonBridge';
import { generatePythonCode } from './helpers/rlmCodeGenerator';
import aiService from './aiService';
import logger from '../utils/logger';

export interface RLMReplConfig {
    rootModel: string;
    subModel: string;
    maxIterations: number;
    maxSubCalls: number;
    pythonTimeout: number;
}

export interface RLMReplResult {
    finalAnswer: string;
    iterations: number;
    subLLMCalls: number;
    processingTime: number;
    pythonExecutions: number;
    cost: {
        rootLLMCost: number;
        subLLMCost: number;
        totalCost: number;
    };
    metadata: {
        sessionId: string;
        strategy: string;
    };
}

export async function processWithReplRLM(
    userQuery: string,
    chunks: SearchResult[],
    querySpec?: QuerySpec,
    options: Partial<RLMReplConfig> = {}
): Promise<RLMReplResult> {
    const startTime = Date.now();
    const sessionId = `repl-${Date.now()}-${Math.random().toString(36).substring(7)}`;

    // Configuration
    const config: RLMReplConfig = {
        rootModel: options.rootModel || process.env.RLM_ROOT_MODEL || 'gemini-3-flash-preview',
        subModel: options.subModel || process.env.RLM_SUB_MODEL || 'gpt-5-nano',
        maxIterations: options.maxIterations || parseInt(process.env.RLM_MAX_ITERATIONS || '20'),
        maxSubCalls: options.maxSubCalls || parseInt(process.env.RLM_MAX_SUB_CALLS || '100'),
        pythonTimeout: options.pythonTimeout || 300000 // 5 minutes
    };

    logger.info('🚀 Starting REPL-based RLM processing:', {
        sessionId,
        query: userQuery.substring(0, 100),
        chunkCount: chunks.length,
        config
    });

    // Initialize Python bridge
    const pythonBridge = new PythonBridge({
        timeout: config.pythonTimeout
    });

    // Test Python availability
    const isAvailable = await pythonBridge.test();
    if (!isAvailable) {
        logger.error('❌ Python bridge is not available');
        throw new Error('Python bridge is not available. Ensure Python 3 is installed.');
    }

    // Prepare context for Python
    const context = chunks.map((chunk, idx) => ({
        index: idx,
        chunk_id: chunk.chunk_id,
        doc_id: chunk.doc_id,
        text: chunk.text,
        page_number: chunk.page_number,
        original_file_name: chunk.original_file_name,
        metadata: chunk.metadata
    }));

    // Main iteration loop
    let iteration = 0;
    let subLLMCallCount = 0;
    let pythonExecutionCount = 0;
    let llmResponses: string[] = [];
    let previousError: string | undefined;

    while (iteration < config.maxIterations) {
        iteration++;
        logger.info(`🔄 REPL iteration ${iteration}/${config.maxIterations}`);

        try {
            // Step 1: Generate Python code from Root LLM
            const pythonCode = await generatePythonCode(
                {
                    userQuery,
                    iteration,
                    totalChunks: chunks.length,
                    documentCount: new Set(chunks.map(c => c.doc_id)).size,
                    hasLLMResponses: llmResponses.length > 0,
                    previousError
                },
                config.rootModel
            );

            // Step 2: Execute Python code
            pythonExecutionCount++;
            const result = await pythonBridge.execute({
                context,
                code: pythonCode,
                llmResponses: llmResponses.length > 0 ? llmResponses : undefined,
                sessionId
            });

            if (!result.success) {
                logger.error('❌ Python execution error:', result.error);
                previousError = result.error?.message;

                // Try one more time with error context
                if (iteration < config.maxIterations) {
                    continue;
                }

                throw new Error(`Python execution failed: ${result.error?.message}`);
            }

            // Clear previous error on success
            previousError = undefined;

            // Step 3: Check if answer is ready
            if (result.answer.ready) {
                logger.info('✅ Answer ready!', {
                    iterations: iteration,
                    subLLMCalls: subLLMCallCount,
                    pythonExecutions: pythonExecutionCount
                });

                const processingTime = Date.now() - startTime;

                return {
                    finalAnswer: result.answer.content,
                    iterations: iteration,
                    subLLMCalls: subLLMCallCount,
                    processingTime,
                    pythonExecutions: pythonExecutionCount,
                    cost: {
                        rootLLMCost: 0, // TODO: Calculate from token usage
                        subLLMCost: 0,
                        totalCost: 0
                    },
                    metadata: {
                        sessionId,
                        strategy: 'REPL'
                    }
                };
            }

            // Step 4: Process LLM requests
            const llmRequests = result.llmRequests || []; // Defensive: default to empty array
            if (llmRequests.length > 0) {
                logger.info(`🤖 Processing ${llmRequests.length} sub-LLM requests`);

                // Check sub-call limit
                if (subLLMCallCount + llmRequests.length > config.maxSubCalls) {
                    throw new Error(`Would exceed max sub-LLM calls (${config.maxSubCalls})`);
                }

                // Execute sub-LLM calls in parallel
                llmResponses = await Promise.all(
                    llmRequests.map(async (req) => {
                        subLLMCallCount++;

                        const response = await aiService.chat([
                            { role: 'user', content: req.prompt }
                        ], {
                            model: config.subModel,
                            temperature: 0.0,
                            maxTokens: 60000
                        });

                        return response.text;
                    })
                );

                logger.info(`✅ Received ${llmResponses.length} sub-LLM responses`);
            } else {
                // No LLM requests and answer not ready - continue to next iteration
                llmResponses = [];
            }

        } catch (error) {
            logger.error('❌ Error in REPL iteration:', error);
            throw error;
        }
    }

    throw new Error(`Max iterations (${config.maxIterations}) reached without answer`);
}
