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
  logFallbackAttempt,
  GEMINI_MODEL_CHAIN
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
  // Default: 150 seconds (2.5 min) - well under typical network/proxy timeouts
  const requestTimeout = parseInt(process.env.GEMINI_REQUEST_TIMEOUT || '150000');
  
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
      
      // Outer loop: Model fallback (try different models)
      while (true) {
        // Check if we need to move to next model (both key types tried for current model)
        if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys && 
            fallbackState.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
          // Move to next model
          fallbackState = updateFallbackState(fallbackState, false, true);
          logger.info(`🔄 Moving to next model: ${getCurrentModel(fallbackState)}`);
        }
        
        const currentModel = getCurrentModel(fallbackState);
        // Try primary keys first, then backup keys, then next model
        const useBackupKeys = fallbackState.triedPrimaryKeys && !fallbackState.triedBackupKeys && hasBackupCluster();
        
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
        
        // Inner loop: Retry with exponential backoff for current model
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          // ✅ FIX: Get key pool (may switch to backup on 503/timeout)
          let currentKeyPool = getKeyPool();
          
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
          if (options?.temperature !== undefined) {
            generationConfig.temperature = options.temperature;
          }
          if (options?.maxTokens !== undefined) {
            generationConfig.maxOutputTokens = options.maxTokens;
          }
          // ✅ Force JSON output if requested (Gemini-specific)
          if (options?.response_mime_type) {
            generationConfig.responseMimeType = options.response_mime_type;
            logger.info(`🔧 Gemini: responseMimeType SET to "${options.response_mime_type}"`);
          }
          
          logger.info('🔧 Gemini final generation config:', JSON.stringify(generationConfig));

          // ✅ Use Gemini's official countTokens API for accurate token counting
          // This ensures we get the exact token count that Gemini will use
          let officialTokenCount: number | null = null;
          try {
            const tokenCountResult = await genModel.countTokens({ contents: geminiMessages });
            officialTokenCount = tokenCountResult.totalTokens || null;
            logger.info('📊 Gemini official token count (pre-send):', {
              model,
              totalMessages: geminiMessages.length,
              officialTokenCount,
              maxContextTokens: 1048576, // 1M for gemini-3-flash-preview
              withinLimit: officialTokenCount ? officialTokenCount <= 1048576 : null
            });
          } catch (tokenError) {
            logger.warn('⚠️ Failed to get official Gemini token count, using estimation:', {
              error: tokenError instanceof Error ? tokenError.message : String(tokenError)
            });
          }

          // Smart history selection based on tokens
          const lastMessage = geminiMessages[geminiMessages.length - 1];
          const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
          const { history, useChatSession, reason, stats } = selectOptimalHistory(
            geminiMessages,
            currentMessageTokens,
            model
          );

          // ✅ Validate token count before sending to prevent errors
          const finalMessages = useChatSession && history.length > 0
            ? [...history, lastMessage]
            : geminiMessages;
          
          let finalTokenCount = officialTokenCount;
          if (!finalTokenCount) {
            // Fallback: count tokens for final messages using official API
            try {
              const finalTokenResult = await genModel.countTokens({ contents: finalMessages });
              finalTokenCount = finalTokenResult.totalTokens || null;
            } catch (error) {
              // Use estimated count as last resort
              finalTokenCount = stats.totalPayloadTokens;
            }
          }

          const MAX_GEMINI_TOKENS = 1048576; // 1M tokens for gemini-3-flash-preview
          if (finalTokenCount && finalTokenCount > MAX_GEMINI_TOKENS) {
            const errorMsg = `Token count (${finalTokenCount}) exceeds Gemini model limit (${MAX_GEMINI_TOKENS}). Context too large for DIRECT workflow.`;
            logger.error('❌ Token limit exceeded:', {
              officialTokenCount: finalTokenCount,
              maxTokens: MAX_GEMINI_TOKENS,
              excess: finalTokenCount - MAX_GEMINI_TOKENS,
              messageCount: finalMessages.length,
              model
            });
            throw new Error(errorMsg);
          }

          logger.info('📊 Gemini history selection:', {
            totalMessages: geminiMessages.length,
            selectedHistoryMessages: history.length,
            useChatSession,
            reason,
            currentMessageTokens: stats.currentMessageTokens,
            estimatedHistoryTokens: stats.estimatedHistoryTokens,
            totalPayloadTokens: stats.totalPayloadTokens,
            officialTokenCount: finalTokenCount,
            withinLimit: finalTokenCount ? finalTokenCount <= MAX_GEMINI_TOKENS : null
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
              // Use finalMessages (validated token count) instead of geminiMessages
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
          
          // ✅ FAIL-FAST: Check for hard failures (429/503) FIRST - switch immediately, NO retries
          const is429Error = errorMessage.includes('429') || 
                            errorMessage.includes('rate limit') ||
                            errorMessage.includes('quota') ||
                            errorMessage.includes('Too Many Requests');
          const is503Error = errorMessage.includes('503') || 
                            errorMessage.includes('overloaded') ||
                            errorMessage.includes('The model is overloaded') ||
                            errorMessage.includes('Service Unavailable');
          
          // If 429/503, immediately switch to next model/key - don't waste time retrying
          if (is429Error || is503Error) {
            logger.warn(`🚨 Fail-fast: ${is429Error ? '429 Rate Limit' : '503 Overloaded'} detected for ${model} with ${useBackupKeys ? 'backup' : 'primary'} keys. Switching immediately...`);
            
            // Update fallback state
            fallbackState = updateFallbackState(fallbackState, useBackupKeys, false);
            
            // Strategy 1: Try backup keys with same model if primary keys were used
            if (!useBackupKeys && !fallbackState.triedBackupKeys && hasBackupCluster()) {
              logger.info(`🔄 Switching to backup API keys with ${model}`);
              break; // Exit inner loop, continue outer loop with backup keys
            }
            // Strategy 2: Move to next model if both key types tried for current model
            else if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys) {
              if (fallbackState.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
                // Switch to next model
                fallbackState = updateFallbackState(fallbackState, false, true);
                const nextModel = getCurrentModel(fallbackState);
                logger.info(`🔄 Switching to next model: ${nextModel}`);
                break; // Exit inner loop, continue outer loop with next model
              } else {
                // All fallback strategies exhausted
                logger.error('❌ All model fallback strategies exhausted');
                throw new Error(`Gemini chat failed: ${is429Error ? 'Rate limited (429)' : 'Service overloaded (503)'}. Tried all models (${GEMINI_MODEL_CHAIN.join(', ')}) and key clusters. Please try again later.`);
              }
            } else {
              // No more strategies available
              logger.error('❌ No more fallback strategies available');
              throw new Error(`Gemini chat failed: ${is429Error ? 'Rate limited (429)' : 'Service overloaded (503)'}. Please try again later.`);
            }
          }
          
          // For other errors (timeouts, 500, 502, 504), allow limited retries (max 2 attempts)
          const isTimeout = errorMessage.includes('timeout');
          const isOther5xx = errorMessage.includes('500') || 
                            errorMessage.includes('502') || 
                            errorMessage.includes('504');
          
          // Only retry transient network errors (timeouts, 5xx) - max 2 attempts
          const MAX_TRANSIENT_RETRIES = 2;
          if ((isTimeout || isOther5xx) && attempt < MAX_TRANSIENT_RETRIES) {
            if (isTimeout) {
              lastWasTimeout = true;
              const timeoutBackoff = INITIAL_BACKOFF_MS * (attempt + 1);
              
              logger.warn(`⏱️ Gemini timeout (attempt ${attempt + 1}/${MAX_TRANSIENT_RETRIES + 1}), retrying with different key after ${Math.round(timeoutBackoff)}ms...`, {
                model,
                messageCount: messages.length,
                timeout: requestTimeout,
                cluster: getCurrentCluster()
              });
              
              await new Promise(resolve => setTimeout(resolve, timeoutBackoff));
              continue; // Retry with different key
            }
            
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
          
          // If we exhausted transient retries, also switch to next strategy
          if ((isTimeout || isOther5xx) && attempt >= MAX_TRANSIENT_RETRIES) {
            logger.warn(`⚠️ Exhausted transient retries for ${model} with ${useBackupKeys ? 'backup' : 'primary'} keys, attempting fallback...`);
            
            fallbackState = updateFallbackState(fallbackState, useBackupKeys, false);
            
            // Strategy 1: Try backup keys with same model
            if (!useBackupKeys && !fallbackState.triedBackupKeys && hasBackupCluster()) {
              logger.info(`🔄 Will try backup API keys with ${model} on next attempt`);
              break;
            }
            // Strategy 2: Move to next model
            else if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys) {
              if (fallbackState.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
                fallbackState = updateFallbackState(fallbackState, false, true);
                const nextModel = getCurrentModel(fallbackState);
                logger.info(`🔄 Will try next model ${nextModel} with backup keys on next attempt`);
                break;
              } else {
                logger.error('❌ All model fallback strategies exhausted');
                throw new Error(`Gemini chat failed: ${errorMessage}. Tried all models (${GEMINI_MODEL_CHAIN.join(', ')}) and key clusters. Please try again later.`);
              }
            } else {
              logger.error('❌ No more fallback strategies available');
              throw new Error(`Gemini chat failed: ${errorMessage}. Please try again later.`);
            }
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
      
      // Outer loop: Model fallback (try different models)
      while (true) {
        // Check if we need to move to next model (both key types tried for current model)
        if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys && 
            fallbackState.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
          // Move to next model
          fallbackState = updateFallbackState(fallbackState, false, true);
          logger.info(`🔄 Moving to next model: ${getCurrentModel(fallbackState)}`);
        }
        
        const currentModel = getCurrentModel(fallbackState);
        // Try primary keys first, then backup keys, then next model
        const useBackupKeys = fallbackState.triedPrimaryKeys && !fallbackState.triedBackupKeys && hasBackupCluster();
        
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
          if (options?.temperature !== undefined) {
            generationConfig.temperature = options.temperature;
          }
          if (options?.maxTokens !== undefined) {
            generationConfig.maxOutputTokens = options.maxTokens;
          }
          // ✅ Force JSON output if requested (Gemini-specific)
          if (options?.response_mime_type) {
            generationConfig.responseMimeType = options.response_mime_type;
          }
          
          // ✅ Use Gemini's official countTokens API for accurate token counting
          let officialTokenCount: number | null = null;
          try {
            const tokenCountResult = await genModel.countTokens({ contents: geminiMessages });
            officialTokenCount = tokenCountResult.totalTokens || null;
            logger.info('📊 Gemini official token count (pre-stream):', {
              model,
              totalMessages: geminiMessages.length,
              officialTokenCount,
              maxContextTokens: 1048576,
              withinLimit: officialTokenCount ? officialTokenCount <= 1048576 : null
            });
          } catch (tokenError) {
            logger.warn('⚠️ Failed to get official Gemini token count, using estimation:', {
              error: tokenError instanceof Error ? tokenError.message : String(tokenError)
            });
          }

          // Smart history selection based on tokens
          const lastMessage = geminiMessages[geminiMessages.length - 1];
          const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
          const { history, useChatSession, reason, stats } = selectOptimalHistory(
            geminiMessages,
            currentMessageTokens,
            model
          );

          // ✅ Validate token count before sending to prevent errors
          const finalMessages = useChatSession && history.length > 0
            ? [...history, lastMessage]
            : geminiMessages;
          
          let finalTokenCount = officialTokenCount;
          if (!finalTokenCount) {
            try {
              const finalTokenResult = await genModel.countTokens({ contents: finalMessages });
              finalTokenCount = finalTokenResult.totalTokens || null;
            } catch (error) {
              finalTokenCount = stats.totalPayloadTokens;
            }
          }

          const MAX_GEMINI_TOKENS = 1048576;
          if (finalTokenCount && finalTokenCount > MAX_GEMINI_TOKENS) {
            const errorMsg = `Token count (${finalTokenCount}) exceeds Gemini model limit (${MAX_GEMINI_TOKENS}). Context too large for DIRECT workflow.`;
            logger.error('❌ Token limit exceeded (stream):', {
              officialTokenCount: finalTokenCount,
              maxTokens: MAX_GEMINI_TOKENS,
              excess: finalTokenCount - MAX_GEMINI_TOKENS,
              messageCount: finalMessages.length,
              model
            });
            throw new Error(errorMsg);
          }

          // Start streaming
          const nodeStream = new Readable({
            read() {}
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
                  // Use finalMessages (validated token count) instead of geminiMessages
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
          
          // ✅ FAIL-FAST: Check for hard failures (429/503) FIRST - switch immediately, NO retries
          const is429Error = errorMessage.includes('429') || 
                            errorMessage.includes('rate limit') ||
                            errorMessage.includes('quota') ||
                            errorMessage.includes('Too Many Requests');
          const is503Error = errorMessage.includes('503') || 
                            errorMessage.includes('overloaded') ||
                            errorMessage.includes('The model is overloaded') ||
                            errorMessage.includes('Service Unavailable');
          
          // If 429/503, immediately switch to next model/key - don't waste time retrying
          if (is429Error || is503Error) {
            logger.warn(`🚨 Fail-fast: ${is429Error ? '429 Rate Limit' : '503 Overloaded'} detected for ${model} stream with ${useBackupKeys ? 'backup' : 'primary'} keys. Switching immediately...`);
            
            // Update fallback state
            fallbackState = updateFallbackState(fallbackState, useBackupKeys, false);
            
            // Strategy 1: Try backup keys with same model if primary keys were used
            if (!useBackupKeys && !fallbackState.triedBackupKeys && hasBackupCluster()) {
              logger.info(`🔄 Switching to backup API keys with ${model}`);
              break; // Exit inner loop, continue outer loop with backup keys
            }
            // Strategy 2: Move to next model if both key types tried for current model
            else if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys) {
              if (fallbackState.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
                // Switch to next model
                fallbackState = updateFallbackState(fallbackState, false, true);
                const nextModel = getCurrentModel(fallbackState);
                logger.info(`🔄 Switching to next model: ${nextModel}`);
                break; // Exit inner loop, continue outer loop with next model
              } else {
                // All fallback strategies exhausted
                logger.error('❌ All model fallback strategies exhausted for stream');
                throw new Error(`Gemini stream failed: ${is429Error ? 'Rate limited (429)' : 'Service overloaded (503)'}. Tried all models (${GEMINI_MODEL_CHAIN.join(', ')}) and key clusters. Please try again later.`);
              }
            } else {
              // No more strategies available
              logger.error('❌ No more fallback strategies available for stream');
              throw new Error(`Gemini stream failed: ${is429Error ? 'Rate limited (429)' : 'Service overloaded (503)'}. Please try again later.`);
            }
          }
          
          // For other errors (timeouts, 500, 502, 504), allow limited retries (max 2 attempts)
          const isTimeout = errorMessage.includes('timeout');
          const isOther5xx = errorMessage.includes('500') || 
                            errorMessage.includes('502') || 
                            errorMessage.includes('504');
          
          // Only retry transient network errors (timeouts, 5xx) - max 2 attempts
          const MAX_TRANSIENT_RETRIES = 2;
          if ((isTimeout || isOther5xx) && attempt < MAX_TRANSIENT_RETRIES) {
            if (isTimeout) {
              lastWasTimeout = true;
              const timeoutBackoff = INITIAL_BACKOFF_MS * (attempt + 1);
              
              logger.warn(`⏱️ Gemini stream timeout (attempt ${attempt + 1}/${MAX_TRANSIENT_RETRIES + 1}), retrying with different key after ${Math.round(timeoutBackoff)}ms...`, {
                model,
                messageCount: messages.length,
                timeout: requestTimeout,
                cluster: getCurrentCluster()
              });
              
              await new Promise(resolve => setTimeout(resolve, timeoutBackoff));
              continue; // Retry with different key
            }
            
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
          
          // If we exhausted transient retries, also switch to next strategy
          if ((isTimeout || isOther5xx) && attempt >= MAX_TRANSIENT_RETRIES) {
            logger.warn(`⚠️ Exhausted transient retries for ${model} stream with ${useBackupKeys ? 'backup' : 'primary'} keys, attempting fallback...`);
            
            fallbackState = updateFallbackState(fallbackState, useBackupKeys, false);
            
            // Strategy 1: Try backup keys with same model
            if (!useBackupKeys && !fallbackState.triedBackupKeys && hasBackupCluster()) {
              logger.info(`🔄 Will try backup API keys with ${model} on next attempt`);
              break;
            }
            // Strategy 2: Move to next model
            else if (fallbackState.triedPrimaryKeys && fallbackState.triedBackupKeys) {
              if (fallbackState.currentModelIndex < GEMINI_MODEL_CHAIN.length - 1) {
                fallbackState = updateFallbackState(fallbackState, false, true);
                const nextModel = getCurrentModel(fallbackState);
                logger.info(`🔄 Will try next model ${nextModel} with backup keys on next attempt`);
                break;
              } else {
                logger.error('❌ All model fallback strategies exhausted for stream');
                throw new Error(`Gemini stream failed: ${errorMessage}. Tried all models (${GEMINI_MODEL_CHAIN.join(', ')}) and key clusters. Please try again later.`);
              }
            } else {
              logger.error('❌ No more fallback strategies available for stream');
              throw new Error(`Gemini stream failed: ${errorMessage}. Please try again later.`);
            }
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
