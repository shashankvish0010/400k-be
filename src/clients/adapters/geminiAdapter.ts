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
import { getKeyPool } from '../../utils/geminiKeyPool';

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
  const defaultModel = process.env.GEMINI_MODEL || 'gemini-3-pro-preview';
  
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
      let model = options?.model || defaultModel;
      if (model.startsWith('gpt-')) {
        logger.warn(`⚠️ GPT model name "${model}" provided to Gemini adapter, using default: ${defaultModel}`);
        model = defaultModel;
      }
      
      let lastError: any;
      
      // Retry loop for 503 overload errors
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          // Get next available API key (will wait if all keys are at rate limit)
          const apiKey = await keyPool.getKeyWithWait();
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

          // Smart history selection based on tokens
          const lastMessage = geminiMessages[geminiMessages.length - 1];
          const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
          const { history, useChatSession, reason, stats } = selectOptimalHistory(
            geminiMessages,
            currentMessageTokens,
            model
          );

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
              // Include all messages in contents when not using chat session
              response = await genModel.generateContent({
                contents: geminiMessages,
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
          
          // Check if this is a retryable error (503, 429, 5xx)
          // Best practice: Retry on transient server errors and rate limits
          const isRetryableError = 
            errorMessage.includes('503') || 
            errorMessage.includes('429') ||
            errorMessage.includes('500') ||
            errorMessage.includes('502') ||
            errorMessage.includes('504') ||
            errorMessage.includes('Service Unavailable') ||
            errorMessage.includes('overloaded') ||
            errorMessage.includes('The model is overloaded') ||
            errorMessage.includes('rate limit') ||
            errorMessage.includes('quota') ||
            errorMessage.includes('Too Many Requests');
          
          // Retry on retryable errors with exponential backoff + jitter
          if (isRetryableError && attempt < MAX_RETRIES) {
            // Exponential backoff: 500ms → 1s → 2s → 4s → 8s (with jitter)
            const baseBackoff = INITIAL_BACKOFF_MS * Math.pow(2, attempt);
            const cappedBackoff = Math.min(baseBackoff, MAX_BACKOFF_MS);
            const jitter = Math.floor(Math.random() * 250); // 0-250ms random jitter
            const backoffMs = cappedBackoff + jitter;
            
            logger.warn(`⚠️ Gemini transient error (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying after ${Math.round(backoffMs)}ms...`, {
              model,
              messageCount: messages.length,
              error: errorMessage.substring(0, 200),
              errorType: errorMessage.includes('503') ? '503-overloaded' : 
                        errorMessage.includes('429') ? '429-rate-limit' : '5xx-server-error'
            });
            
            // Wait before retry
            await new Promise(resolve => setTimeout(resolve, backoffMs));
            continue; // Retry the request
          }
          
          // Not a retryable error, or max retries reached - handle normally
          logger.error('❌ Gemini chat failed:', {
            error: errorMessage,
            isTimeout: errorMessage.includes('timeout'),
            isRetryableError,
            attempt: attempt + 1,
            maxRetries: MAX_RETRIES + 1,
            messageCount: messages.length,
            model
          });
          
          // Distinguish timeout errors (don't retry these)
          if (errorMessage.includes('timeout')) {
            throw new Error(`Gemini API request timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
          }
          
          // If we exhausted retries on retryable error, provide more context
          if (isRetryableError && attempt >= MAX_RETRIES) {
            const errorType = errorMessage.includes('503') ? 'overloaded (503)' : 
                            errorMessage.includes('429') ? 'rate limited (429)' : 'server error (5xx)';
            throw new Error(`Gemini chat failed: ${errorType}. Retried ${MAX_RETRIES + 1} times with exponential backoff. Please try again later. Original error: ${errorMessage}`);
          }
          
          // Other errors - throw as is
          throw new Error(`Gemini chat failed: ${errorMessage || 'Unknown error'}`);
        }
      }
      
      // Should never reach here, but TypeScript needs it
      throw lastError || new Error('Gemini chat failed: Unknown error after retries');
    },

    async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
      // If a GPT model name is provided, ignore it and use Gemini default
      let model = options?.model || defaultModel;
      if (model.startsWith('gpt-')) {
        logger.warn(`⚠️ GPT model name "${model}" provided to Gemini adapter, using default: ${defaultModel}`);
        model = defaultModel;
      }
      
      let lastError: any;
      
      // Retry loop for 503 overload errors (only for stream initialization)
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          // Get next available API key (will wait if all keys are at rate limit)
          const apiKey = await keyPool.getKeyWithWait();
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
          
          // Smart history selection based on tokens
          const lastMessage = geminiMessages[geminiMessages.length - 1];
          const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
          const { history, useChatSession, reason, stats } = selectOptimalHistory(
            geminiMessages,
            currentMessageTokens,
            model
          );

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
                  streamResult = await genModel.generateContentStream({
                    contents: geminiMessages,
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
              const errorMessage = err?.message || String(err) || '';
              const isRetryableError = 
                errorMessage.includes('503') || 
                errorMessage.includes('429') ||
                errorMessage.includes('500') ||
                errorMessage.includes('502') ||
                errorMessage.includes('504') ||
                errorMessage.includes('Service Unavailable') ||
                errorMessage.includes('overloaded') ||
                errorMessage.includes('The model is overloaded') ||
                errorMessage.includes('rate limit') ||
                errorMessage.includes('quota') ||
                errorMessage.includes('Too Many Requests');
              
              // If it's a retryable error and we haven't exhausted retries, we'll retry in outer loop
              if (isRetryableError && attempt < MAX_RETRIES) {
                // This will be caught by outer try-catch and retried
                throw err;
              }
              
              // Other errors or max retries reached - destroy stream
              logger.error('❌ Gemini stream error:', {
                error: errorMessage,
                isTimeout: errorMessage.includes('timeout'),
                isRetryableError,
                attempt: attempt + 1,
                messageCount: messages.length,
                model
              });
              nodeStream.destroy(err as Error);
            }
          })();

          // If we reach here, stream was successfully initialized
          return nodeStream;
        } catch (error: any) {
          lastError = error;
          const errorMessage = error?.message || String(error) || '';
          
          // Check if this is a retryable error (503, 429, 5xx)
          const isRetryableError = 
            errorMessage.includes('503') || 
            errorMessage.includes('429') ||
            errorMessage.includes('500') ||
            errorMessage.includes('502') ||
            errorMessage.includes('504') ||
            errorMessage.includes('Service Unavailable') ||
            errorMessage.includes('overloaded') ||
            errorMessage.includes('The model is overloaded') ||
            errorMessage.includes('rate limit') ||
            errorMessage.includes('quota') ||
            errorMessage.includes('Too Many Requests');
          
          // Retry on retryable errors with exponential backoff + jitter
          if (isRetryableError && attempt < MAX_RETRIES) {
            // Exponential backoff: 500ms → 1s → 2s → 4s → 8s (with jitter)
            const baseBackoff = INITIAL_BACKOFF_MS * Math.pow(2, attempt);
            const cappedBackoff = Math.min(baseBackoff, MAX_BACKOFF_MS);
            const jitter = Math.floor(Math.random() * 250); // 0-250ms random jitter
            const backoffMs = cappedBackoff + jitter;
            
            logger.warn(`⚠️ Gemini stream transient error (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying after ${Math.round(backoffMs)}ms...`, {
              model,
              messageCount: messages.length,
              error: errorMessage.substring(0, 200),
              errorType: errorMessage.includes('503') ? '503-overloaded' : 
                        errorMessage.includes('429') ? '429-rate-limit' : '5xx-server-error'
            });
            
            // Wait before retry
            await new Promise(resolve => setTimeout(resolve, backoffMs));
            continue; // Retry the request
          }
          
          // Not a retryable error, or max retries reached - handle normally
          logger.error('❌ Gemini stream failed:', {
            error: errorMessage,
            isTimeout: errorMessage.includes('timeout'),
            isRetryableError,
            attempt: attempt + 1,
            maxRetries: MAX_RETRIES + 1,
            messageCount: messages.length,
            model
          });
          
          // Distinguish timeout errors
          if (errorMessage.includes('timeout')) {
            throw new Error(`Gemini API stream initialization timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
          }
          
          // If we exhausted retries on retryable error, provide more context
          if (isRetryableError && attempt >= MAX_RETRIES) {
            const errorType = errorMessage.includes('503') ? 'overloaded (503)' : 
                            errorMessage.includes('429') ? 'rate limited (429)' : 'server error (5xx)';
            throw new Error(`Gemini stream failed: ${errorType}. Retried ${MAX_RETRIES + 1} times with exponential backoff. Please try again later. Original error: ${errorMessage}`);
          }
          
          // Other errors - throw as is
          throw new Error(`Gemini stream failed: ${errorMessage || 'Unknown error'}`);
        }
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
