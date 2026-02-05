/**
 * RLM Response Service
 * 
 * Implements Recursive Language Model (RLM) for handling large-context queries
 * Architecture: Tool-Use / Function Calling (Gemini-optimized)
 * 
 * Key Features:
 * - Orchestrates a Root LLM (Thinking/Reasoning model)
 * - Executes safe structured Tools (batch_process, read_chunks)
 * - Recursive sub-calls with fast Sub-LLM (Flash)
 * - Scales to infinite tokens via map-reduce strategies
 */

import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import {
    RLMContext,
    RLMResult,
    RLMConfig,
    RLMExecutionStep,
    SubLLMCall,
    SubLLMResponse
} from '../types/rlmTypes';
import {
    initializeRLMContext,
    determineRLMStrategy,
    buildRLMSystemPrompt,
    buildSubLLMPrompt,
    parseToolCalls,
    calculateRLMCost,
    validateRLMConfig
} from './helpers/rlmHelpers';
import { executeToolCalls } from './helpers/rlmToolExecutor';
import aiService, { ChatMessage } from './aiService';
import logger from '../utils/logger';
import { ProgressCallback, ProgressStep } from '../types/progressTypes';

/**
 * Process query using Recursive Language Model (RLM) architecture
 */
export async function processWithRLM(
    userQuery: string,
    allChunks: SearchResult[],
    querySpec?: QuerySpec,
    options: {
        tenantId?: string;
        maxIterations?: number;
        maxSubCalls?: number;
        progressCallback?: ProgressCallback;
    } = {}
): Promise<RLMResult> {
    const startTime = Date.now();
    const sessionId = `rlm-${Date.now()}-${Math.random().toString(36).substring(7)}`;

    logger.info('🚀 Starting RLM processing (Tool-Use Mode):', {
        sessionId,
        query: userQuery.substring(0, 100),
        chunkCount: allChunks.length
    });

    // Initialize configuration
    const primaryProvider = process.env.PRIMARY_RLM_MODEL_PROVIDER?.toLowerCase() || 'gemini';

    // Select models based on primary provider
    const defaultRoot = primaryProvider === 'openai'
        ? process.env.OPENAI_RLM_ROOT_MODEL || 'gpt-5-mini'
        : process.env.GEMINI_RLM_ROOT_MODEL || 'gemini-3-flash-preview';

    const defaultSub = primaryProvider === 'openai'
        ? process.env.OPENAI_RLM_SUB_MODEL || 'gpt-5-mini'
        : process.env.GEMINI_RLM_SUB_MODEL || 'gemini-3-flash-preview';

    const config: RLMConfig = {
        rootModel: process.env.RLM_ROOT_MODEL || defaultRoot,
        subModel: process.env.RLM_SUB_MODEL || defaultSub,
        maxIterations: options.maxIterations || 30,
        maxSubCalls: options.maxSubCalls || 100,
        maxProcessingTime: 15 * 60 * 1000, // 15 minutes
        subLLMContextSize: 500000,
        verbose: process.env.RLM_VERBOSE === 'true',
        tenantId: options.tenantId
    };

    // Validate configuration
    const validation = validateRLMConfig(config);
    if (!validation.valid) {
        throw new Error(`Invalid RLM configuration: ${validation.errors.join(', ')}`);
    }

    // Initialize RLM context
    const context = initializeRLMContext(allChunks, sessionId);
    const decompositionPlan = determineRLMStrategy(context, userQuery);

    logger.info('📋 RLM decomposition plan:', decompositionPlan);

    // Update progress
    if (options.progressCallback) {
        await options.progressCallback({
            percentage: 10,
            step: ProgressStep.PROCESSING,
            message: 'Initializing RLM...',
            details: `Strategy: ${decompositionPlan.strategy}`,
            metadata: { chunksProcessed: 0, totalChunks: allChunks.length }
        });
    }

    // Build system prompt
    const systemPrompt = buildRLMSystemPrompt(context, decompositionPlan);

    // Track usage
    let rootTokens = { input: 0, output: 0 };
    let subTokens = { input: 0, output: 0 };
    let totalSubCalls = 0;

    // Sub-LLM Handler
    const handleSubLLMCall = async (call: SubLLMCall): Promise<SubLLMResponse> => {
        totalSubCalls++;
        if (totalSubCalls > config.maxSubCalls) {
            throw new Error(`Exceeded maximum sub-LLM calls (${config.maxSubCalls})`);
        }

        const subStartTime = Date.now();
        const subPrompt = buildSubLLMPrompt(call.query, call.context, userQuery);

        const response = await aiService.chat([
            { role: 'user', content: subPrompt }
        ], {
            model: config.subModel,
            temperature: call.temperature,
            maxTokens: call.maxTokens
        });

        const latency = Date.now() - subStartTime;
        subTokens.input += response.usage?.inputTokens || 0;
        subTokens.output += response.usage?.outputTokens || 0;

        return {
            response: response.text,
            tokensUsed: {
                input: response.usage?.inputTokens || 0,
                output: response.usage?.outputTokens || 0
            },
            model: config.subModel,
            latency
        };
    };

    // Chat History
    const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Original Query: "${userQuery}"\n\nBegin your analysis according to the plan.` }
    ];

    // Main Loop
    let iteration = 0;
    let finalAnswer: string | undefined;
    let continueProcessing = true;

    while (continueProcessing && iteration < config.maxIterations) {
        iteration++;
        context.iteration = iteration;
        logger.info(`🔄 RLM iteration ${iteration}/${config.maxIterations}`);

        if (Date.now() - startTime > config.maxProcessingTime) break;

        // Progress update
        if (options.progressCallback) {
            await options.progressCallback({
                percentage: Math.min(90, 10 + (iteration / config.maxIterations) * 80),
                step: ProgressStep.ITERATION,
                message: `RLM Iteration ${iteration}`,
                details: `Sub-calls: ${totalSubCalls}. Analyzing...`
            });
        }

        // Call Root LLM
        const rootResponse = await aiService.chat(messages, {
            model: config.rootModel,
            temperature: 0.3,
            maxTokens: 8000
        });

        rootTokens.input += rootResponse.usage?.inputTokens || 0;
        rootTokens.output += rootResponse.usage?.outputTokens || 0;
        messages.push({ role: 'assistant', content: rootResponse.text });

        // Parse Tool Calls
        const { thought, toolCalls } = parseToolCalls(rootResponse.text);

        logger.info(`🤔 Thought: ${thought}`);
        if (toolCalls.length > 0) {
            logger.info(`🛠️ Executing ${toolCalls.length} tool calls...`);

            // Execute Tools
            const results = await executeToolCalls(toolCalls, context, handleSubLLMCall);

            // Check for Final Answer
            const finalResult = results.find(r => r.metadata?.isFinal);
            if (finalResult) {
                finalAnswer = finalResult.output;
                continueProcessing = false;
            }

            // Add results to history
            const toolOutputMessage = results.map(r =>
                `Tool Call [${r.toolCallId}] Output:\n${r.output}`
            ).join('\n\n');

            messages.push({ role: 'user', content: `Tool Outputs:\n${toolOutputMessage}` });

            // Add step to history
            context.executionHistory.push({
                stepNumber: context.executionHistory.length + 1,
                stepType: finalAnswer ? 'FINAL_ANSWER' : 'TOOL_CALL',
                thought,
                toolCalls,
                toolOutputs: results,
                timestamp: new Date(),
                tokensUsed: {
                    input: rootResponse.usage?.inputTokens || 0,
                    output: rootResponse.usage?.outputTokens || 0
                }
            });

        } else {
            // No tools called - model might be asking for clarification or just thinking
            logger.warn('⚠️ No tools called in this step.');

            // If the model just outputted text without tools, check if it looks like an answer
            if (!thought && rootResponse.text.length > 100) {
                // It might have just answered directly despite instructions
                finalAnswer = rootResponse.text;
                continueProcessing = false;
            } else {
                messages.push({ role: 'user', content: "Please use the available tools to proceed. Remember to output JSON." });
            }
        }
    }

    if (!finalAnswer) {
        finalAnswer = "Unable to generate a complete answer within the iteration limit.";
    }

    const processingTime = Date.now() - startTime;
    const cost = calculateRLMCost(rootTokens, subTokens, config.rootModel, config.subModel);
    const usedChunkIds = Array.from(context.usedChunkIds);
    const cleanContext = { ...context, contextData: [] };

    const result: RLMResult = {
        finalAnswer,
        rootModel: config.rootModel!,
        subModel: config.subModel!,
        context: cleanContext as RLMContext,
        totalIterations: iteration,
        totalSubCalls,
        cost,
        tokens: {
            rootLLMTokens: rootTokens,
            subLLMTokens: subTokens,
            totalTokens: rootTokens.input + rootTokens.output + subTokens.input + subTokens.output
        },
        processingTime,
        usedChunkIds
    };

    // Final update
    if (options.progressCallback) {
        await options.progressCallback({
            percentage: 100,
            step: ProgressStep.COMPLETE,
            message: 'Complete',
            details: `Finished in ${processingTime}ms`
        });
    }

    logger.info('✅ RLM Processing Complete', { cost: cost.totalCost, time: processingTime });
    return result;
}

/**
 * Get default RLM configuration
 */
export function getDefaultRLMConfig(): Partial<RLMConfig> {
    const primaryProvider = process.env.PRIMARY_RLM_MODEL_PROVIDER?.toLowerCase() || 'gemini';
    const defaultRoot = primaryProvider === 'openai'
        ? process.env.OPENAI_RLM_ROOT_MODEL || 'gpt-5-mini'
        : process.env.GEMINI_RLM_ROOT_MODEL || 'gemini-3-flash-preview';

    const defaultSub = primaryProvider === 'openai'
        ? process.env.OPENAI_RLM_SUB_MODEL || 'gpt-5-mini'
        : process.env.GEMINI_RLM_SUB_MODEL || 'gemini-3-flash-preview';

    return {
        rootModel: process.env.RLM_ROOT_MODEL || defaultRoot,
        subModel: process.env.RLM_SUB_MODEL || defaultSub,
        maxIterations: parseInt(process.env.RLM_MAX_ITERATIONS || '30', 10),
        maxSubCalls: parseInt(process.env.RLM_MAX_SUB_CALLS || '100', 10),
        maxProcessingTime: parseInt(process.env.RLM_MAX_PROCESSING_TIME || '900000', 10),
        subLLMContextSize: parseInt(process.env.RLM_SUB_CONTEXT_SIZE || '500000', 10),
        verbose: process.env.RLM_VERBOSE === 'true'
    };
}
