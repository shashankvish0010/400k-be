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
    let defaultRoot, defaultSub;
    if (primaryProvider === 'openai') {
        defaultRoot = process.env.OPENAI_RLM_ROOT_MODEL || 'gpt-5-mini';
        defaultSub = process.env.OPENAI_RLM_SUB_MODEL || 'gpt-5-mini';
    } else if (primaryProvider === 'minimax') {
        defaultRoot = process.env.MINIMAX_RLM_ROOT_MODEL || 'abab6.5s-chat';
        defaultSub = process.env.MINIMAX_RLM_SUB_MODEL || 'abab6.5s-chat';
    } else {
        defaultRoot = process.env.GEMINI_RLM_ROOT_MODEL || 'gemini-3-flash-preview';
        defaultSub = process.env.GEMINI_RLM_SUB_MODEL || 'gemini-3-flash-preview';
    }

    const subContextSize = primaryProvider === 'minimax' ? 200000 : 500000;

    const config: RLMConfig = {
        rootModel: process.env.RLM_ROOT_MODEL || defaultRoot,
        subModel: process.env.RLM_SUB_MODEL || defaultSub,
        maxIterations: options.maxIterations || 30,
        maxSubCalls: options.maxSubCalls || 100,
        maxProcessingTime: 15 * 60 * 1000, // 15 minutes
        subLLMContextSize: parseInt(process.env.RLM_SUB_CONTEXT_SIZE || subContextSize.toString(), 10),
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

    // Build system prompt — now passes userQuery and parties for Risk 1 + 4 fixes
    const parties = querySpec?.parties?.filter(Boolean) as string[] | undefined;
    const systemPrompt = buildRLMSystemPrompt(context, decompositionPlan, userQuery, parties);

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
        // Risk 3 + 4 fix: pass originalQuery and parties into sub-LLM prompt builder
        const subPrompt = buildSubLLMPrompt(call.query, call.context, userQuery, parties);

        const response = await aiService.chat([
            { role: 'user', content: subPrompt }
        ], {
            model: config.subModel,
            temperature: call.temperature,
            maxTokens: call.maxTokens,
            thinkingLevel: (process.env.GEMINI_THINKING_LEVEL_SUB || 'minimal') as any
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

    // Message history controls — prevent root LLM context overflow across iterations.
    // Each sub-LLM output can be 500-2000 chars; 100 outputs per iteration × 10 iterations
    // would easily exceed MiniMax's 204K token root LLM limit.
    const HISTORY_MAX_OUTPUT_CHARS = parseInt(process.env.RLM_HISTORY_MAX_OUTPUT_CHARS || '8000', 10);
    const HISTORY_MAX_OUTPUTS_KEPT = parseInt(process.env.RLM_HISTORY_MAX_OUTPUTS_KEPT || '100', 10);

    // Running findings accumulator: collects non-"NOT FOUND" sub-LLM extractions across all iterations.
    // This ensures no findings are lost even when old messages are pruned from history.
    const runningFindings: string[] = [];
    let totalChunksScanned = 0;
    let totalOutputsInHistory = 0;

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
            maxTokens: 8000,
            thinkingLevel: (process.env.GEMINI_THINKING_LEVEL_ROOT || 'high') as any
        });

        rootTokens.input += rootResponse.usage?.inputTokens || 0;
        rootTokens.output += rootResponse.usage?.outputTokens || 0;
        messages.push({ role: 'assistant', content: rootResponse.text });

        // Parse Tool Calls
        const { thought, toolCalls } = parseToolCalls(rootResponse.text);

        logger.info(`🤔 Thought: ${thought}`);
        if (toolCalls.length > 0) {
            logger.info(`🛠️ Executing ${toolCalls.length} tool calls...`);

            // Risk 5 fix: Prevent final_answer from short-circuiting while batch_process
            // calls are in the same round. If the root LLM issues both simultaneously,
            // defer the final_answer until the next iteration so it can incorporate batch results.
            const hasBatchCalls = toolCalls.some(tc => tc.name === 'batch_process' || tc.name === 'read_specific_chunks');
            const hasFinalAnswer = toolCalls.some(tc => tc.name === 'final_answer');

            let callsToExecute = toolCalls;
            if (hasBatchCalls && hasFinalAnswer) {
                logger.warn('⚠️ RLM: final_answer issued in same round as batch_process. Deferring final_answer to preserve accuracy — root LLM must see all batch results first.');
                callsToExecute = toolCalls.filter(tc => tc.name !== 'final_answer');
            }

            // Execute Tools
            const results = await executeToolCalls(callsToExecute, context, handleSubLLMCall);

            // Check for Final Answer (only if no deferral happened)
            if (!hasBatchCalls || !hasFinalAnswer) {
                const finalResult = results.find(r => r.metadata?.isFinal);
                if (finalResult) {
                    finalAnswer = finalResult.output;
                    continueProcessing = false;
                }
            }

            // Add results to history
            const toolOutputMessage = results.map(r =>
                `Tool Call [${r.toolCallId}] Output:\n${r.output}`
            ).join('\n\n');

            // Build history-safe tool output message.
            // Risk: each sub-LLM output may be 500-2000 chars. With 100 tool calls, that's 100-200K chars
            // per iteration — 3-4 iterations fills the root LLM's 204K token window. Fix:
            // 1. Truncate each output to HISTORY_MAX_OUTPUT_CHARS for message history
            // 2. Extract and accumulate non-empty findings into runningFindings before truncation
            // 3. When total outputs in history exceeds HISTORY_MAX_OUTPUTS_KEPT, prune oldest rounds

            const batchOutputs = results.filter(r => !r.metadata?.isFinal);
            const chunkCountCovered = batchOutputs.reduce((sum, r) => {
                // Estimate chunks covered: tool call args hold start/end indices
                const args = toolCalls.find(tc => tc.id === r.toolCallId)?.arguments as any;
                if (args?.start_index !== undefined && args?.end_index !== undefined) {
                    return sum + (args.end_index - args.start_index);
                }
                return sum;
            }, 0);
            totalChunksScanned += chunkCountCovered;

            const historyOutputParts: string[] = [];
            for (const r of batchOutputs) {
                const outputText = r.output || '';
                const isNotFound = outputText.trim().toUpperCase() === 'NOT FOUND';

                // Accumulate findings (non-empty results) into the persistent store
                if (!isNotFound && outputText.trim().length > 0) {
                    const toolArgs = toolCalls.find(tc => tc.id === r.toolCallId)?.arguments as any;
                    const range = toolArgs ? ` [chunks ${toolArgs.start_index}-${toolArgs.end_index}]` : '';
                    // Risk: findings themselves can be large. We store them fully but 
                    // limit the individual finding size to 15,000 for safety.
                    runningFindings.push(`[${r.toolCallId}${range}]: ${outputText.substring(0, 15000)}`);
                }

                // Truncate for history to keep message size bounded
                const truncated = isNotFound
                    ? 'NOT FOUND'
                    : (outputText.length > HISTORY_MAX_OUTPUT_CHARS
                        ? outputText.substring(0, HISTORY_MAX_OUTPUT_CHARS) + '... [truncated for history — full content in findings store]'
                        : outputText);
                historyOutputParts.push(`Tool [${r.toolCallId}]: ${truncated}`);
            }

            totalOutputsInHistory += historyOutputParts.length;

            let toolOutputUserContent: string;
            const allScanned = totalChunksScanned >= context.contextMetadata.totalChunks;

            // Build findings summary for the prompt
            const findingsSummaryText = runningFindings.length > 0
                ? `\n\n## ACCUMULATED FINDINGS SO FAR (${runningFindings.length}):\n${runningFindings.join('\n\n')}`
                : '';

            if (hasBatchCalls && hasFinalAnswer) {
                toolOutputUserContent = `Tool Outputs (${historyOutputParts.length} results, ${totalChunksScanned} chunks scanned so far):\n${historyOutputParts.join('\n')}${findingsSummaryText}\n\n[SYSTEM NOTE: Your final_answer was deferred because batch_process calls were still pending. Now that all batch results are in, please review them and issue your final_answer.]`;
            } else if (allScanned) {
                toolOutputUserContent = `Tool Outputs (${historyOutputParts.length} results, ${totalChunksScanned} chunks scanned so far):\n${historyOutputParts.join('\n')}${findingsSummaryText}\n\n[SYSTEM NOTE: ALL document chunks have been scanned. Do NOT issue any more batch_process or read_specific_chunks calls. You MUST now issue a final_answer using all accumulated findings.]`;
            } else {
                toolOutputUserContent = `Tool Outputs (${historyOutputParts.length} results, ${totalChunksScanned} chunks scanned so far):\n${historyOutputParts.join('\n')}${findingsSummaryText}`;
            }

            // Prune old rounds from message history when it grows too large.
            // Strategy: keep system prompt + first user message + last 4 message pairs (8 messages).
            // The pruned findings are NOT lost because we inject the full 'runningFindings' back into the message content.
            if (totalOutputsInHistory > HISTORY_MAX_OUTPUTS_KEPT) {
                logger.warn(`⚠️ RLM: Message history pruning triggered (${totalOutputsInHistory} outputs). Keeping last 4 rounds.`);
                const systemMsg = messages[0];
                const firstUserMsg = messages[1];
                // Keep only last 8 messages (4 assistant+user pairs)
                const recentMessages = messages.slice(-8);
                const allScanned = totalChunksScanned >= context.contextMetadata.totalChunks;

                let progressNote = '';
                if (allScanned) {
                    progressNote = `\n\n[PROGRESS NOTE: ALL ${totalChunksScanned} chunks have been scanned. ${runningFindings.length} finding(s) accumulated. You MUST call final_answer now!]`;
                } else {
                    progressNote = `\n\n[PROGRESS NOTE: ${totalChunksScanned} chunks scanned so far. ${runningFindings.length} finding(s) accumulated. Continue scanning the rest.]`;
                }

                messages.length = 0;
                messages.push(systemMsg);
                messages.push({
                    role: 'user',
                    content: firstUserMsg.content + findingsSummaryText + progressNote
                });
                for (const m of recentMessages) messages.push(m);
                totalOutputsInHistory = 0; // Reset counter after pruning
            }

            messages.push({ role: 'user', content: toolOutputUserContent });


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
            // No tools called — Risk 7 fix: flag free-text responses as potentially unreliable.
            // The root LLM should ALWAYS use tools; direct text output may be a hallucination
            // from training data rather than a document-grounded answer.
            logger.warn('⚠️ RLM: No tools called in this step. Root LLM produced free-text without using batch_process.');

            if (!thought && rootResponse.text.length > 100) {
                // Free-text accepted, but flag it so downstream consumers know it lacks tool grounding
                logger.warn('⚠️ RLM: Accepting free-text as final answer (no tool calls issued). This response may lack document grounding — verify accuracy.');
                finalAnswer = `[Note: This response was generated without scanning document batches — verify against source documents.]\n\n${rootResponse.text}`;
                continueProcessing = false;
            } else {
                messages.push({ role: 'user', content: "Please use the available tools to proceed. You MUST call batch_process to scan document chunks before providing a final_answer. Do NOT answer from memory — only from documents. Remember to output JSON." });
            }
        }
    }

    if (!finalAnswer) {
        if (runningFindings.length > 0) {
            // We have real extracted findings even though the root LLM never called final_answer.
            // Return them as a structured partial answer rather than a generic error message.
            logger.warn(`⚠️ RLM: Iteration limit reached but ${runningFindings.length} findings accumulated. Returning partial answer.`);
            finalAnswer = `Note: The analysis covered ${totalChunksScanned} of ${context.contextMetadata.totalChunks} document segments. The following evidence was extracted:\n\n${runningFindings.join('\n\n')}`;
        } else {
            finalAnswer = `No relevant documents were found after reviewing ${totalChunksScanned} document segments across ${iteration} iterations.`;
        }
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

    let defaultRoot, defaultSub;
    if (primaryProvider === 'openai') {
        defaultRoot = process.env.OPENAI_RLM_ROOT_MODEL || 'gpt-5-mini';
        defaultSub = process.env.OPENAI_RLM_SUB_MODEL || 'gpt-5-mini';
    } else if (primaryProvider === 'minimax') {
        defaultRoot = process.env.MINIMAX_RLM_ROOT_MODEL || 'abab6.5s-chat';
        defaultSub = process.env.MINIMAX_RLM_SUB_MODEL || 'abab6.5s-chat';
    } else {
        defaultRoot = process.env.GEMINI_RLM_ROOT_MODEL || 'gemini-3-flash-preview';
        defaultSub = process.env.GEMINI_RLM_SUB_MODEL || 'gemini-3-flash-preview';
    }

    const subContextSize = primaryProvider === 'minimax' ? 200000 : 500000;

    return {
        rootModel: process.env.RLM_ROOT_MODEL || defaultRoot,
        subModel: process.env.RLM_SUB_MODEL || defaultSub,
        maxIterations: parseInt(process.env.RLM_MAX_ITERATIONS || '30', 10),
        maxSubCalls: parseInt(process.env.RLM_MAX_SUB_CALLS || '100', 10),
        maxProcessingTime: parseInt(process.env.RLM_MAX_PROCESSING_TIME || '900000', 10),
        subLLMContextSize: parseInt(process.env.RLM_SUB_CONTEXT_SIZE || subContextSize.toString(), 10),
        verbose: process.env.RLM_VERBOSE === 'true'
    };
}
