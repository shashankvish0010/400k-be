/**
 * Gemini Adapter
 * 
 * Handles all Google Gemini API interactions including Gemini 3 Pro
 */

import { Readable } from 'stream';
import { GoogleGenerativeAI } from '@google/generative-ai';
import {
  AIProviderAdapter,
  ChatMessage,
  ChatRequestOptions,
  ChatResponse,
  EmbeddingOptions,
  EmbeddingResult,
} from '../../services/aiService';
import logger from '../../utils/logger';
import { countTokens } from '../../utils/contextWindowManager';
import { selectOptimalHistory } from '../../utils/geminiHistoryManager';
import { getKeyPool, switchToBackupCluster, switchToPrimaryCluster, getCurrentCluster, hasBackupCluster } from '../../utils/geminiKeyPool';
import {
  createFallbackState,
  isFallbackableError,
  updateFallbackState,
  prepareKeyPoolForStrategy,
  getCurrentModel,
  GEMINI_MODEL_CHAIN,
  getNextFallbackStrategy
} from '../../utils/geminiModelFallback';

/**
 * Convert ChatMessage format to Gemini format
 */
function convertMessagesToGeminiFormat(messages: ChatMessage[]): any[] {
  const geminiMessages: any[] = [];

  for (const msg of messages) {
    // Gemini uses 'user' and 'model' roles (not 'assistant')
    if (msg.role === 'system') {
      // System messages in Gemini are handled via systemInstruction
      // For now, we'll prepend to first user message
      continue;
    } else if (msg.role === 'assistant') {
      geminiMessages.push({
        role: 'model',
        parts: [{ text: msg.content }]
      });
    } else if (msg.role === 'user') {
      geminiMessages.push({
        role: 'user',
        parts: [{ text: msg.content }]
      });
    }
  }

  return geminiMessages;
}

/**
 * Extract system prompt from messages
 */
function extractSystemPrompt(messages: ChatMessage[]): string | undefined {
  const systemMessage = messages.find(msg => msg.role === 'system');
  return systemMessage?.content;
}

/**
 * Create Gemini Adapter
 * Implements AIProviderAdapter for Google Gemini API
 * Uses key pool for load balancing across multiple API keys
 */
export function createGeminiAdapter(): AIProviderAdapter {
  const defaultModel = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';

  // Configurable timeout - long enough for complex RAG, but catches network issues
  // Default: 90 seconds (1.5 min) - optimized for fast failover to backup models
  const requestTimeout = parseInt(process.env.GEMINI_REQUEST_TIMEOUT || '90000');

  // Retry configuration for transient errors (503, 429, 5xx)
  // Best practice: 5 retries with exponential backoff starting at 500ms
  const MAX_RETRIES = parseInt(process.env.GEMINI_MAX_RETRIES || '5', 10);
  const INITIAL_BACKOFF_MS = parseInt(process.env.GEMINI_RETRY_BACKOFF_MS || '500', 10); // Start with 500ms (best practice)
  const MAX_BACKOFF_MS = parseInt(process.env.GEMINI_MAX_BACKOFF_MS || '16000', 10); // Cap at 16 seconds

  // Initialize key pool (validates that at least one key exists)
  const keyPool = getKeyPool();

  return {
    async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
      // If a GPT model name is provided, ignore it and use Gemini default
      let requestedModel = options?.model || defaultModel;
      if (requestedModel.startsWith('gpt-')) {
        logger.warn(`⚠️ GPT model name "${requestedModel}" provided to Gemini adapter, using default: ${defaultModel}`);
        requestedModel = defaultModel;
      }

      // Initialize fallback state
      let fallbackState = createFallbackState(requestedModel);
      let lastError: any;
      let previousWasBackup = false;

      let useBackupKeys = false; // Initialize to primary cluster cluster

      // Outer loop: Model fallback (try different models)
      while (true) {
        const currentModel = getCurrentModel(fallbackState);

        // Check if all strategies exhausted
        if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys &&
          fallbackState.currentModelIndex >= GEMINI_MODEL_CHAIN.length - 1) {
          logger.error('❌ All model fallback strategies exhausted');
          throw lastError || new Error('Gemini chat failed: All model fallback strategies exhausted');
        }

        // Prepare key pool for current strategy
        prepareKeyPoolForStrategy(useBackupKeys, previousWasBackup);
        previousWasBackup = useBackupKeys;

        // Log fallback attempt if switching models or keys (only if we've tried something before)
        if (lastError && (useBackupKeys || fallbackState.triedPrimaryKeys)) {
          const previousModel = fallbackState.originalModel || GEMINI_MODEL_CHAIN[0];
          const isModelSwitch = currentModel !== previousModel && fallbackState.currentModelIndex > 0;
          const isKeySwitch = useBackupKeys && fallbackState.triedPrimaryKeys;

          if (isModelSwitch) {
            logger.warn(`🔄 Model fallback: Switching from ${previousModel} to ${currentModel} due to: ${lastError?.message?.substring(0, 100) || 'Unknown error'}`);
          } else if (isKeySwitch) {
            logger.warn(`🔄 Key fallback: Switching to backup API keys for ${currentModel} due to: ${lastError?.message?.substring(0, 100) || 'Unknown error'}`);
          }
        }

        const model = currentModel;
        let lastWasTimeout = false;
        let useMinimalThinking = false; // "Fail-Better" flag
        const isGemini3 = model.includes('gemini-3');

        // Inner loop: Retry with exponential backoff for current model
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          try {
            // ✅ FIX: Get key pool (may switch to backup on 503/timeout)
            // Use specific pool if requested in metadata (for hierarchical massive parallelism)
            const requestedPoolName = options?.metadata?.poolName as string | undefined;
            let currentKeyPool = getKeyPool(requestedPoolName);

            // ✅ FIX: Use least-used key if previous attempt was a timeout (try different key)
            // Otherwise use normal round-robin
            const apiKey = lastWasTimeout
              ? await currentKeyPool.getLeastUsedKeyWithWait()
              : await currentKeyPool.getKeyWithWait();

            lastWasTimeout = false; // Reset flag
            const genAI = new GoogleGenerativeAI(apiKey);

            const genModel = genAI.getGenerativeModel({
              model: model,
              systemInstruction: extractSystemPrompt(messages)
            });

            // Filter out system messages and convert to Gemini format
            const nonSystemMessages = messages.filter(msg => msg.role !== 'system');
            const geminiMessages = convertMessagesToGeminiFormat(nonSystemMessages);

            // Build generation config
            const generationConfig: any = {};

            // ✅ Gemini 3 Recommendation: Default temperature to 1.0 for optimal reasoning
            if (options?.temperature !== undefined) {
              generationConfig.temperature = options.temperature;
            } else if (isGemini3) {
              generationConfig.temperature = 1.0;
            }

            if (options?.maxTokens !== undefined) {
              generationConfig.maxOutputTokens = options.maxTokens;
            }

            // ✅ Gemini 3 Feature: Thinking Level
            if (isGemini3) {
              const supportsThinking = model.includes('flash') || model.includes('pro');
              const level = options?.thinkingLevel || (useMinimalThinking ? 'minimal' : 'low');

              generationConfig.thinkingConfig = {
                thinkingLevel: level as any
              };

              if (useMinimalThinking) {
                logger.info(`⚡ Gemini: Using "minimal" thinking level for ${model}`);
              } else {
                logger.info(`⚡ Gemini: Using "${level}" thinking level for ${model}`);
              }
            }


            // ✅ Force JSON output if requested (Gemini-specific)
            if (options?.response_mime_type) {
              generationConfig.responseMimeType = options.response_mime_type;
              logger.info(`🔧 Gemini: responseMimeType SET to "${options.response_mime_type}"`);
            }

            logger.info('🔧 Gemini final generation config:', JSON.stringify(generationConfig));

            // Smart history selection based on tokens
            const lastMessage = geminiMessages[geminiMessages.length - 1];
            const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
            const { history, useChatSession, reason, stats } = selectOptimalHistory(
              geminiMessages,
              currentMessageTokens,
              model
            );

            // Prepare final messages for sending
            const finalMessages = useChatSession && history.length > 0
              ? [...history, lastMessage]
              : geminiMessages;

            logger.info('📊 Gemini history selection:', {
              totalMessages: geminiMessages.length,
              selectedHistoryMessages: history.length,
              useChatSession,
              reason,
              currentMessageTokens: stats.currentMessageTokens,
              estimatedHistoryTokens: stats.estimatedHistoryTokens,
              totalPayloadTokens: stats.totalPayloadTokens
            });

            // Create timeout promise
            const timeoutPromise = new Promise<never>((_, reject) => {
              setTimeout(() => {
                reject(new Error(`Gemini API request timeout after ${requestTimeout}ms`));
              }, requestTimeout);
            });

            // Make API call with timeout
            const apiCall = (async () => {
              let response;
              if (useChatSession && history.length > 0) {
                // Use chat session for multi-turn conversations with optimal history
                const chat = genModel.startChat({
                  history: history,
                  generationConfig
                });
                response = await chat.sendMessage(lastMessage.parts[0].text);
              } else {
                // Use generateContent for single messages or large payloads (more efficient)
                response = await genModel.generateContent({
                  contents: finalMessages,
                  generationConfig
                });
              }
              return response;
            })();

            // Log retry attempt for visibility (helps with progress tracking)
            if (attempt > 0) {
              logger.info(`🔄 Gemini retry attempt ${attempt + 1}/${MAX_RETRIES + 1} for model ${model}`);
            }

            const response = await Promise.race([apiCall, timeoutPromise]);

            const responseText = response.response.text();

            // ✅ Check if response was truncated
            const candidates = (response.response as any).candidates;
            const finishReason = candidates?.[0]?.finishReason;


            if (finishReason === 'MAX_TOKENS' || finishReason === 'max_tokens') {
              logger.warn('⚠️ Gemini response TRUNCATED due to MAX_TOKENS!', {
                responseLength: responseText.length,
                maxTokens: generationConfig.maxOutputTokens
              });
            }

            // Extract usage information if available
            const usageMetadata = (response.response as any).usageMetadata;
            const usage = usageMetadata ? {
              inputTokens: usageMetadata.promptTokenCount,
              outputTokens: usageMetadata.candidatesTokenCount,
              totalTokens: usageMetadata.totalTokenCount
            } : undefined;

            // Success - return response
            return {
              text: responseText,
              model: model,
              usage,
              raw: response.response
            };
          } catch (error: any) {
            lastError = error;
            const errorMessage = error?.message || String(error) || '';

            // ✅ FAIL-FAST: Check for hard failures (429/503/Timeout) FIRST - switch immediately, NO retries
            // Timeouts are treated as fail-fast because they usually indicate model/load issues
            const isTimeout = errorMessage.includes('timeout');
            const is429Error = errorMessage.includes('429') ||
              errorMessage.includes('rate limit') ||
              errorMessage.includes('quota') ||
              errorMessage.includes('Too Many Requests');
            const is503Error = errorMessage.includes('503') ||
              errorMessage.includes('overloaded') ||
              errorMessage.includes('The model is overloaded') ||
              errorMessage.includes('Service Unavailable');

            // ✅ FAIL-FAST: Check for failures that require switching model/key
            // 429/503/Timeout: Switch immediately
            // Other 5xx after retries: Switch then
            const isOther5xx = errorMessage.includes('500') || errorMessage.includes('502') || errorMessage.includes('504');
            const MAX_TRANSIENT_RETRIES = 2;

            if (is429Error || is503Error || isTimeout || (isOther5xx && attempt >= MAX_TRANSIENT_RETRIES)) {
              // ✅ SPECIAL CASE for Gemini 3 Flash: If it timed out on 'low', try 'high' once before switching models
              const supportsMinimal = isGemini3 && model.includes('flash');
              if (isTimeout && supportsMinimal && !useMinimalThinking) {
                logger.warn(`⚠️ Gemini Timeout detected on ${model} (low thinking). Retrying with "minimal" thinking level before fallback...`);
                useMinimalThinking = true;
                lastWasTimeout = true;
                continue; // Retry inner loop with same model but minimal thinking
              }

              const errorType = is429Error ? '429 Rate Limit' : (is503Error ? '503 Overloaded' : (isTimeout ? 'Timeout' : 'Max 5xx Retries'));

              if (isOther5xx && attempt >= MAX_TRANSIENT_RETRIES) {
                logger.warn(`⚠️ Exhausted transient retries for ${model}, attempting fallback...`);
              }

              // Get next strategy from helper
              const nextStrategy = getNextFallbackStrategy(fallbackState);

              if (nextStrategy) {
                const isModelSwitch = nextStrategy.model !== model;
                const isKeySwitch = nextStrategy.useBackupKeys !== useBackupKeys;

                logger.warn(`🚨 Fail-fast: ${errorType} detected for ${model} with ${useBackupKeys ? 'backup' : 'primary'} keys.`);

                // Update state for next attempt
                fallbackState = updateFallbackState(fallbackState, nextStrategy.model, nextStrategy.useBackupKeys);
                useBackupKeys = nextStrategy.useBackupKeys;

                if (isModelSwitch) {
                  logger.info(`🔄 Switching to next model: ${nextStrategy.model}`);
                } else if (isKeySwitch) {
                  logger.info(`🔄 Switching to backup API key cluster for ${model}`);
                }

                break; // Exit inner loop, continue outer loop with new strategy
              } else {
                // All fallback strategies exhausted
                logger.error(`❌ All Gemini fallback strategies exhausted for ${errorType}`);
                throw new Error(`Gemini chat failed: ${errorType}. Tried all models (${GEMINI_MODEL_CHAIN.join(', ')}) and key clusters. Please try again later.`);
              }
            }

            // For other transient server errors (500, 502, 504), allow limited retries (max 2 attempts)
            if (isOther5xx && attempt < MAX_TRANSIENT_RETRIES) {
              // Short backoff for other 5xx errors
              const backoffMs = INITIAL_BACKOFF_MS * (attempt + 1);
              logger.warn(`⚠️ Gemini transient error (attempt ${attempt + 1}/${MAX_TRANSIENT_RETRIES + 1}), retrying after ${Math.round(backoffMs)}ms...`, {
                model,
                messageCount: messages.length,
                error: errorMessage.substring(0, 200),
                errorType: '5xx-server-error',
                cluster: getCurrentCluster()
              });

              await new Promise(resolve => setTimeout(resolve, backoffMs));
              continue; // Retry the request
            }



            // Non-retryable error - throw immediately
            logger.error('❌ Gemini chat failed (non-retryable):', {
              error: errorMessage,
              attempt: attempt + 1,
              messageCount: messages.length,
              model,
              cluster: getCurrentCluster()
            });

            throw new Error(`Gemini chat failed: ${errorMessage || 'Unknown error'}`);
          }
        }

        // If we reach here, inner loop completed without success
        // If we broke from the inner loop due to fallback, continue outer loop
        // If we exhausted all retries without fallback, the error was thrown above
        // This should not happen if we returned successfully (we return early on success)
        continue; // Continue outer loop to try next fallback strategy
      }

      // Should never reach here, but TypeScript needs it
      throw lastError || new Error('Gemini chat failed: Unknown error after retries');
    },

    async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
      // If a GPT model name is provided, ignore it and use Gemini default
      let requestedModel = options?.model || defaultModel;
      if (requestedModel.startsWith('gpt-')) {
        logger.warn(`⚠️ GPT model name "${requestedModel}" provided to Gemini adapter, using default: ${defaultModel}`);
        requestedModel = defaultModel;
      }

      // Initialize fallback state
      let fallbackState = createFallbackState(requestedModel);
      let lastError: any;
      let previousWasBackup = false;

      let useBackupKeys = false; // Initialize to primary cluster

      // Outer loop: Model fallback (try different models)
      while (true) {
        const currentModel = getCurrentModel(fallbackState);

        // Check if all strategies exhausted
        if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys &&
          fallbackState.currentModelIndex >= GEMINI_MODEL_CHAIN.length - 1) {
          logger.error('❌ All model fallback strategies exhausted');
          throw lastError || new Error('Gemini chat failed: All model fallback strategies exhausted');
        }

        // Prepare key pool for current strategy
        prepareKeyPoolForStrategy(useBackupKeys, previousWasBackup);
        previousWasBackup = useBackupKeys;

        // Log fallback attempt if switching models or keys (only if we've tried something before)
        if (lastError && (useBackupKeys || fallbackState.triedPrimaryKeys)) {
          const previousModel = fallbackState.originalModel || GEMINI_MODEL_CHAIN[0];
          const isModelSwitch = currentModel !== previousModel && fallbackState.currentModelIndex > 0;
          const isKeySwitch = useBackupKeys && fallbackState.triedPrimaryKeys;

          if (isModelSwitch) {
            logger.warn(`🔄 Model fallback: Switching from ${previousModel} to ${currentModel} due to: ${lastError?.message?.substring(0, 100) || 'Unknown error'}`);
          } else if (isKeySwitch) {
            logger.warn(`🔄 Key fallback: Switching to backup API keys for ${currentModel} due to: ${lastError?.message?.substring(0, 100) || 'Unknown error'}`);
          }
        }

        const model = currentModel;
        let lastWasTimeout = false;
        let useMinimalThinking = false; // "Fail-Better" flag
        const isGemini3 = model.includes('gemini-3');

        // Inner loop: Retry with exponential backoff for current model
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          try {
            // ✅ FIX: Get key pool (may switch to backup on 503/timeout)
            let currentKeyPool = getKeyPool();

            // ✅ FIX: Use least-used key if previous attempt was a timeout (try different key)
            const apiKey = lastWasTimeout
              ? await currentKeyPool.getLeastUsedKeyWithWait()
              : await currentKeyPool.getKeyWithWait();

            lastWasTimeout = false; // Reset flag
            const genAI = new GoogleGenerativeAI(apiKey);

            const genModel = genAI.getGenerativeModel({
              model: model,
              systemInstruction: extractSystemPrompt(messages)
            });

            // Filter out system messages and convert to Gemini format
            const nonSystemMessages = messages.filter(msg => msg.role !== 'system');
            const geminiMessages = convertMessagesToGeminiFormat(nonSystemMessages);

            // Build generation config
            const generationConfig: any = {};

            // ✅ Gemini 3 Recommendation: Default temperature to 1.0 for optimal reasoning
            if (options?.temperature !== undefined) {
              generationConfig.temperature = options.temperature;
            } else if (isGemini3) {
              generationConfig.temperature = 1.0;
            }

            if (options?.maxTokens !== undefined) {
              generationConfig.maxOutputTokens = options.maxTokens;
            }

            // ✅ Gemini 3 Feature: Thinking Level
            if (isGemini3) {
              const level = options?.thinkingLevel || (useMinimalThinking ? 'minimal' : 'low');

              generationConfig.thinkingConfig = {
                thinkingLevel: level as any
              };

              if (useMinimalThinking) {
                logger.info(`⚡ Gemini: Using "minimal" thinking level for ${model} stream`);
              } else {
                logger.info(`⚡ Gemini: Using "${level}" thinking level for ${model} stream`);
              }
            }

            // ✅ Force JSON output if requested (Gemini-specific)
            if (options?.response_mime_type) {
              generationConfig.responseMimeType = options.response_mime_type;
            }

            // Smart history selection based on tokens
            const lastMessage = geminiMessages[geminiMessages.length - 1];
            const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
            const { history, useChatSession, reason, stats } = selectOptimalHistory(
              geminiMessages,
              currentMessageTokens,
              model
            );

            // Prepare final messages for sending
            const finalMessages = useChatSession && history.length > 0
              ? [...history, lastMessage]
              : geminiMessages;

            // Start streaming
            const nodeStream = new Readable({
              read() { }
            });

            // Create timeout promise for initial API call
            const timeoutPromise = new Promise<never>((_, reject) => {
              setTimeout(() => {
                reject(new Error(`Gemini API stream initialization timeout after ${requestTimeout}ms`));
              }, requestTimeout);
            });

            (async () => {
              try {
                // Wrap initial API call with timeout
                const streamInitCall = (async () => {
                  let streamResult;
                  if (useChatSession && history.length > 0) {
                    // Use chat session for multi-turn conversations with optimal history
                    const chat = genModel.startChat({
                      history: history,
                      generationConfig
                    });
                    streamResult = await chat.sendMessageStream(lastMessage.parts[0].text);
                  } else {
                    // Use generateContentStream for single messages or large payloads
                    streamResult = await genModel.generateContentStream({
                      contents: finalMessages,
                      generationConfig
                    });
                  }
                  return streamResult;
                })();

                const streamResult = await Promise.race([streamInitCall, timeoutPromise]);

                // Access the stream property which is the async iterable
                const stream = streamResult.stream;
                for await (const chunk of stream) {
                  const text = chunk.text();
                  if (text) {
                    nodeStream.push(Buffer.from(text, 'utf-8'));
                  }
                }
                nodeStream.push(null);
              } catch (err: any) {
                // Stream errors are propagated to outer catch for fail-fast handling
                throw err;
              }
            })();

            // If we reach here, stream was successfully initialized
            return nodeStream;
          } catch (error: any) {
            lastError = error;
            const errorMessage = error?.message || String(error) || '';

            // ✅ FAIL-FAST: Check for hard failures (429/503/Timeout) FIRST - switch immediately, NO retries
            const isTimeout = errorMessage.includes('timeout');
            const is429Error = errorMessage.includes('429') ||
              errorMessage.includes('rate limit') ||
              errorMessage.includes('quota') ||
              errorMessage.includes('Too Many Requests');
            const is503Error = errorMessage.includes('503') ||
              errorMessage.includes('overloaded') ||
              errorMessage.includes('The model is overloaded') ||
              errorMessage.includes('Service Unavailable');

            // ✅ FAIL-FAST: Check for failures that require switching model/key
            const isOther5xx = errorMessage.includes('500') || errorMessage.includes('502') || errorMessage.includes('504');
            const MAX_TRANSIENT_RETRIES = 2;

            if (is429Error || is503Error || isTimeout || (isOther5xx && attempt >= MAX_TRANSIENT_RETRIES)) {
              // ✅ SPECIAL CASE for Gemini 3 Flash: If it timed out on 'low', try 'high' once before switching models
              const supportsMinimal = isGemini3 && model.includes('flash');
              if (isTimeout && supportsMinimal && !useMinimalThinking) {
                logger.warn(`⚠️ Gemini Timeout detected on ${model} stream (low thinking). Retrying with "minimal" thinking level before fallback...`);
                useMinimalThinking = true;
                lastWasTimeout = true;
                continue; // Retry inner loop with same model but minimal thinking
              }

              const errorType = is429Error ? '429 Rate Limit' : (is503Error ? '503 Overloaded' : (isTimeout ? 'Timeout' : 'Max 5xx Retries'));

              if (isOther5xx && attempt >= MAX_TRANSIENT_RETRIES) {
                logger.warn(`⚠️ Exhausted transient retries for ${model} stream, attempting fallback...`);
              }

              // Get next strategy from helper
              const nextStrategy = getNextFallbackStrategy(fallbackState);

              if (nextStrategy) {
                const isModelSwitch = nextStrategy.model !== model;
                const isKeySwitch = nextStrategy.useBackupKeys !== useBackupKeys;

                logger.warn(`🚨 Fail-fast: ${errorType} detected for ${model} stream with ${useBackupKeys ? 'backup' : 'primary'} keys.`);

                // Update state for next attempt
                fallbackState = updateFallbackState(fallbackState, nextStrategy.model, nextStrategy.useBackupKeys);
                useBackupKeys = nextStrategy.useBackupKeys;

                if (isModelSwitch) {
                  logger.info(`🔄 Switching to next model: ${nextStrategy.model} for stream`);
                } else if (isKeySwitch) {
                  logger.info(`🔄 Switching to backup API key cluster for ${model} stream`);
                }

                break; // Exit inner loop, continue outer loop with new strategy
              } else {
                // All fallback strategies exhausted
                logger.error(`❌ All Gemini fallback strategies exhausted for ${errorType} stream`);
                throw new Error(`Gemini stream failed: ${errorType}. Tried all models (${GEMINI_MODEL_CHAIN.join(', ')}) and key clusters. Please try again later.`);
              }
            }

            // For other transient server errors (500, 502, 504), allow limited retries (max 2 attempts)
            if (isOther5xx && attempt < MAX_TRANSIENT_RETRIES) {
              // Short backoff for other 5xx errors
              const backoffMs = INITIAL_BACKOFF_MS * (attempt + 1);
              logger.warn(`⚠️ Gemini stream transient error (attempt ${attempt + 1}/${MAX_TRANSIENT_RETRIES + 1}), retrying after ${Math.round(backoffMs)}ms...`, {
                model,
                messageCount: messages.length,
                error: errorMessage.substring(0, 200),
                errorType: '5xx-server-error',
                cluster: getCurrentCluster()
              });

              await new Promise(resolve => setTimeout(resolve, backoffMs));
              continue; // Retry the request
            }



            // Non-retryable error - throw immediately
            logger.error('❌ Gemini stream failed (non-retryable):', {
              error: errorMessage,
              attempt: attempt + 1,
              messageCount: messages.length,
              model,
              cluster: getCurrentCluster()
            });

            throw new Error(`Gemini stream failed: ${errorMessage || 'Unknown error'}`);
          }
        }

        // If we reach here, inner loop completed without success
        // If we broke from the inner loop due to fallback, continue outer loop
        // If we exhausted all retries without fallback, the error was thrown above
        // This should not happen if we returned successfully (we return early on success)
        continue; // Continue outer loop to try next fallback strategy
      }

      // Should never reach here, but TypeScript needs it
      throw lastError || new Error('Gemini stream failed: Unknown error after retries');
    },

    async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
      // Embeddings are not supported for Gemini. Use GPT adapter for embeddings.
      throw new Error('Embeddings are not supported for Gemini. Use GPT adapter for embeddings.');
    }
  };
}
