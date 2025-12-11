/**
 * GPT/OpenAI Adapter
 * 
 * Handles all GPT/OpenAI API interactions including GPT-5 specific features
 */

import { Readable } from 'stream';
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
import { createClaudeAdapter } from './claudeAdapter';

/**
 * Maximum context tokens for different OpenAI models
 */
const MAX_CONTEXT_TOKENS: Record<string, number> = {
  'gpt-5.1': 400000,
  'gpt-5-latest': 400000,
  'gpt-5-nano': 128000,
  'gpt-4o': 128000,
  'gpt-4o-mini': 128000,
  'gpt-4-turbo': 128000,
  'gpt-4': 8192,
  'gpt-3.5-turbo': 16385,
};

/**
 * Calculate safe max_tokens based on prompt size and model context window
 * Applies 5-10% safety margin to prevent token limit errors
 */
function calculateSafeMaxTokens(
  model: string,
  messages: ChatMessage[],
  requestedMaxTokens: number,
  tools?: any[]
): { safeMaxTokens: number; promptTokens: number; contextWindow: number; appliedMargin: number } {
  // Get model context window (default to 128k if unknown)
  const contextWindow = MAX_CONTEXT_TOKENS[model] || MAX_CONTEXT_TOKENS['gpt-4o'] || 128000;
  
  // Estimate prompt tokens
  let promptTokens = 0;
  for (const msg of messages) {
    if (msg.content) {
      promptTokens += countTokens(msg.content);
    }
  }
  
  // Add overhead for message structure, system prompts, etc. (roughly 10% overhead)
  const messageOverhead = Math.ceil(promptTokens * 0.1);
  
  // Estimate tool tokens if present
  let toolTokens = 0;
  if (tools && Array.isArray(tools)) {
    const toolsJson = JSON.stringify(tools);
    toolTokens = countTokens(toolsJson);
  }
  
  const totalPromptTokens = promptTokens + messageOverhead + toolTokens;
  
  // Apply 7.5% safety margin (middle of 5-10% range)
  const safetyMargin = 0.075;
  const availableForCompletion = Math.floor(contextWindow * (1 - safetyMargin)) - totalPromptTokens;
  
  // Safe max is the minimum of requested and available
  const safeMaxTokens = Math.max(1, Math.min(requestedMaxTokens, availableForCompletion));
  
  return {
    safeMaxTokens,
    promptTokens: totalPromptTokens,
    contextWindow,
    appliedMargin: safetyMargin * 100,
  };
}

/**
 * Sleep helper for retry backoff
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Create GPT/OpenAI Adapter
 * Compatible with OpenAI API and Azure OpenAI via environment configuration
 */
export function createGPTAdapter(): AIProviderAdapter {
  const apiKey = process.env.OPENAI_API_KEY || '';
  const baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  const defaultModel = process.env.OPENAI_MODEL || 'gpt-5.1';
  
  // Lazy load Claude adapter for fallback (only if needed)
  let claudeAdapter: AIProviderAdapter | null = null;
  const getClaudeAdapter = (): AIProviderAdapter => {
    if (!claudeAdapter) {
      claudeAdapter = createClaudeAdapter();
    }
    return claudeAdapter;
  };

  return {
    async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
      const model = options?.model || defaultModel;
      const temperature = model === 'gpt-5-nano' ? undefined : options?.temperature ?? 0.2;
      const requestedMaxTokens = options?.maxTokens ?? 2000;
      const useCompletionTokens = model.startsWith('gpt-5');
      const supportsAdvancedControls = model.includes('gpt-5-nano');
      const tools = (options as any)?.tools;

      // Calculate safe max tokens with safety margin
      const tokenCalc = calculateSafeMaxTokens(model, messages, requestedMaxTokens, tools);
      const safeMaxTokens = tokenCalc.safeMaxTokens;

      // Check if we have enough headroom
      if (safeMaxTokens <= 0) {
        logger.error('❌ No headroom for completion tokens:', {
          model,
          promptTokens: tokenCalc.promptTokens,
          contextWindow: tokenCalc.contextWindow,
          availableForCompletion: tokenCalc.contextWindow * (1 - tokenCalc.appliedMargin / 100) - tokenCalc.promptTokens
        });
        throw new Error(`Prompt tokens (${tokenCalc.promptTokens}) exceed available context window (${tokenCalc.contextWindow}) with safety margin. Please reduce prompt size.`);
      }

      // Retry configuration
      const MAX_RETRIES = 3;
      const INITIAL_BACKOFF_MS = 1000; // 1 second
      let lastError: Error | null = null;
      let lastResponse: ChatResponse | null = null;

      // Retry loop with exponential backoff
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          // Adjust max tokens on retry if previous attempt was truncated
          let currentMaxTokens = safeMaxTokens;
          if (attempt > 0 && lastResponse) {
            // If previous attempt was truncated, reduce max tokens by 20% for retry
            currentMaxTokens = Math.max(100, Math.floor(safeMaxTokens * 0.8));
          }

          const requestBody: Record<string, any> = {
            model,
            messages,
            ...(temperature !== undefined ? { temperature } : {}),
            ...(useCompletionTokens
              ? { max_completion_tokens: currentMaxTokens }
              : { max_tokens: currentMaxTokens }
            ),
          };

          if (supportsAdvancedControls && options?.reasoning) {
            requestBody.reasoning = options.reasoning;
          }
          if (supportsAdvancedControls && options?.text) {
            requestBody.text = options.text;
          }

          // Add function calling support (tools)
          if (tools && Array.isArray(tools)) {
            requestBody.tools = tools;
            requestBody.tool_choice = (options as any).functionCall === 'auto' ? 'auto' : undefined;
          }
          
          const res = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
          });
          
          if (!res.ok) {
            const errorText = await res.text();
            const error = new Error(`OpenAI chat failed: ${res.status} ${errorText}`);
            lastError = error;
            
            // Don't retry on 4xx errors (client errors)
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
              logger.error('❌ Client error, not retrying:', {
                status: res.status,
                errorText: errorText.substring(0, 200)
              });
              throw error;
            }
            
            // Retry on 5xx errors and 429 (rate limit)
            if (attempt < MAX_RETRIES) {
              const backoffMs = INITIAL_BACKOFF_MS * Math.pow(2, attempt) + Math.random() * 1000; // Exponential backoff with jitter
              logger.warn(`⚠️ Request failed (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying after ${Math.round(backoffMs)}ms:`, {
                status: res.status,
                errorText: errorText.substring(0, 200)
              });
              await sleep(backoffMs);
              continue;
            }
            
            throw error;
          }
          
          const json: any = await res.json();
          const choice = json.choices?.[0];
          let responseText = choice?.message?.content ?? '';
          const finishReason = choice?.finish_reason;
          const isTruncated = finishReason === 'length';
          const isEmpty = !responseText || responseText.trim().length === 0;
          const isFiltered = finishReason === 'content_filter';

          // Handle truncation - retry with smaller max_tokens if we have retries left
          if (isTruncated && attempt < MAX_RETRIES) {
            lastResponse = {
              text: responseText,
              model: json.model ?? model,
              usage: {
                inputTokens: json.usage?.prompt_tokens,
                outputTokens: json.usage?.completion_tokens,
                totalTokens: json.usage?.total_tokens,
              },
              raw: json,
            };
            // Continue to retry with smaller max_tokens
            continue;
          }

          // Handle empty or filtered responses - retry if we have attempts left
          if ((isEmpty || isFiltered) && attempt < MAX_RETRIES) {
            const backoffMs = INITIAL_BACKOFF_MS * Math.pow(2, attempt) + Math.random() * 1000;
            await sleep(backoffMs);
            continue;
          }

          // If we get here, either we have content or we've exhausted retries
          if (isEmpty) {
            logger.error('❌ Empty response after all retries:', {
              attempts: attempt + 1,
              finishReason,
              usage: json.usage,
              model: json.model
            });
            
            // Fallback to Claude adapter
            try {
              const claudeAdapter = getClaudeAdapter();
              const fallbackResponse = await claudeAdapter.chat(messages, {
                ...options,
                maxTokens: Math.min(options?.maxTokens || 4096, 4096) // Claude's default max
              });
              
              return fallbackResponse;
            } catch (fallbackError: any) {
              logger.error('❌ Claude fallback also failed:', {
                error: fallbackError.message
              });
              // Return the empty response with metadata
              responseText = '[Empty response from API after retries and fallback]';
            }
          }

          // Log metrics for successful or final response
          if (isTruncated) {
            logger.warn('⚠️ Response truncated (final attempt):', {
              maxTokens: currentMaxTokens,
              outputTokens: json.usage?.completion_tokens,
              contentLength: responseText.length
            });
          }

          return {
            text: responseText,
            model: json.model ?? model,
            usage: {
              inputTokens: json.usage?.prompt_tokens,
              outputTokens: json.usage?.completion_tokens,
              totalTokens: json.usage?.total_tokens,
            },
            raw: json,
          };
        } catch (error: any) {
          lastError = error;
          
          // If this is the last attempt, try Claude fallback
          if (attempt === MAX_RETRIES) {
            logger.error('❌ All OpenAI retries exhausted, falling back to Claude:', {
              attempts: attempt + 1,
              error: error.message
            });
            
            try {
              const claudeAdapter = getClaudeAdapter();
              const fallbackResponse = await claudeAdapter.chat(messages, {
                ...options,
                maxTokens: Math.min(options?.maxTokens || 4096, 4096)
              });
              
              return fallbackResponse;
            } catch (fallbackError: any) {
              logger.error('❌ Claude fallback also failed:', {
                error: fallbackError.message
              });
              throw new Error(`OpenAI chat failed after ${MAX_RETRIES + 1} attempts and Claude fallback failed: ${error.message}`);
            }
          }
          
          // Exponential backoff before retry
          if (attempt < MAX_RETRIES) {
            const backoffMs = INITIAL_BACKOFF_MS * Math.pow(2, attempt) + Math.random() * 1000;
            logger.warn(`⚠️ Request error (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying after ${Math.round(backoffMs)}ms:`, {
              error: error.message
            });
            await sleep(backoffMs);
          }
        }
      }

      // Should never reach here, but TypeScript needs it
      throw lastError || new Error('Unexpected error in chat retry loop');
    },

    async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
      const model = options?.model || defaultModel;
      const temperature = model === 'gpt-5-nano' ? undefined : options?.temperature ?? 0.2;
      const requestedMaxTokens = options?.maxTokens ?? 2000;
      const useCompletionTokens = model.startsWith('gpt-5');
      const supportsAdvancedControls = model.includes('gpt-5-nano');
      const tools = (options as any)?.tools;

      // Calculate safe max tokens with safety margin
      const tokenCalc = calculateSafeMaxTokens(model, messages, requestedMaxTokens, tools);
      const safeMaxTokens = tokenCalc.safeMaxTokens;
      
      // Check if we have enough headroom
      if (safeMaxTokens <= 0) {
        logger.error('❌ No headroom for completion tokens in stream:', {
          model,
          promptTokens: tokenCalc.promptTokens,
          contextWindow: tokenCalc.contextWindow
        });
        throw new Error(`Prompt tokens (${tokenCalc.promptTokens}) exceed available context window (${tokenCalc.contextWindow}) with safety margin. Please reduce prompt size.`);
      }

      const requestBody: Record<string, any> = {
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(useCompletionTokens
          ? { max_completion_tokens: safeMaxTokens }
          : { max_tokens: safeMaxTokens }
        ),
        stream: true,
      };

      if (supportsAdvancedControls && options?.reasoning) {
        requestBody.reasoning = options.reasoning;
      }
      if (supportsAdvancedControls && options?.text) {
        requestBody.text = options.text;
      }

      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });
      
      if (!res.ok || !res.body) {
        const errorText = await res.text();
        logger.error('❌ OpenAI stream failed:', {
          status: res.status,
          errorText: errorText.substring(0, 200)
        });
        throw new Error(`OpenAI stream failed: ${res.status} ${errorText}`);
      }
      
      // Node 18+ fetch returns a web ReadableStream; convert to Node Readable
      const reader = res.body.getReader();
      const nodeStream = new Readable({
        read() {},
      });
      
      (async () => {
        try {
          let done = false;
          let buffer = '';
          let isTruncated = false;
          
          while (!done) {
            const result = await reader.read();
            done = result.done ?? false;
            
            if (result.value) {
              buffer += Buffer.from(result.value).toString('utf-8');
              nodeStream.push(Buffer.from(result.value));
              
              // Check for truncation in stream (look for "finish_reason":"length" in SSE data)
              if (buffer.includes('"finish_reason":"length"')) {
                isTruncated = true;
              }
            }
          }
          
          nodeStream.push(null);
        } catch (err) {
          logger.error('❌ Stream error:', {
            error: err instanceof Error ? err.message : String(err)
          });
          nodeStream.destroy(err as Error);
        }
      })();
      
      return nodeStream;
    },

    async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
      const model = options?.model || process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
      const inputs = Array.isArray(input) ? input : [input];
      
      const res = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          input: inputs,
        }),
      });
      
      if (!res.ok) {
        const errorText = await res.text();
        logger.error('❌ OpenAI Embeddings Error:', {
          status: res.status,
          statusText: res.statusText,
          errorText,
          model,
          inputCount: inputs.length
        });
        throw new Error(`OpenAI embeddings failed: ${res.status} ${errorText}`);
      }
      
      const json: any = await res.json();
      const results: EmbeddingResult[] = json.data.map((d: any) => ({
        vector: d.embedding,
        model: json.model ?? model,
        dimensions: d.embedding?.length ?? (options?.dimensions ?? 0),
      }));
      
      return Array.isArray(input) ? results : results[0];
    }
  };
}
