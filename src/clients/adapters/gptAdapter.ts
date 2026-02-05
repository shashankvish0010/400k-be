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
import { createGeminiAdapter } from './geminiAdapter';

/**
 * Maximum context tokens for different OpenAI models
 * based on official docs and reasonable 2026 defaults.
 */
const MAX_CONTEXT_TOKENS: Record<string, number> = {
  'gpt-5.1': 200000,
  'gpt-5.2': 200000,
  'gpt-5-latest': 200000,
  'gpt-5-mini': 128000,
  'gpt-5-nano': 128000,
  'gpt-4o': 128000,
  'gpt-4-turbo': 128000,
  'gpt-4': 8192,
  'gpt-3.5-turbo': 16385,
};

// --- Helpers ---

function isReasoningModel(model: string): boolean {
  return model.includes('gpt-5') || model.includes('o1') || model.includes('o3');
}

function calculateSafeMaxTokens(
  model: string,
  messages: ChatMessage[],
  requestedMaxTokens: number,
  tools?: any[]
): { safeMaxTokens: number; promptTokens: number; contextWindow: number; appliedMargin: number } {
  const contextWindow = MAX_CONTEXT_TOKENS[model] || MAX_CONTEXT_TOKENS['gpt-4o'] || 128000;

  let promptTokens = 0;
  for (const msg of messages) {
    if (msg.content) promptTokens += countTokens(msg.content);
  }

  const messageOverhead = Math.ceil(promptTokens * 0.1);
  let toolTokens = 0;
  if (tools && Array.isArray(tools)) {
    toolTokens = countTokens(JSON.stringify(tools));
  }

  const totalPromptTokens = promptTokens + messageOverhead + toolTokens;
  const safetyMargin = 0.075; // 7.5%
  const availableForCompletion = Math.floor(contextWindow * (1 - safetyMargin)) - totalPromptTokens;

  // Ensure we request at least 1 token, but cap at requestedMaxTokens
  const safeMaxTokens = Math.max(1, Math.min(requestedMaxTokens, availableForCompletion));

  return {
    safeMaxTokens,
    promptTokens: totalPromptTokens,
    contextWindow,
    appliedMargin: safetyMargin * 100,
  };
}

function buildRequestBody(
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  options?: ChatRequestOptions,
  stream: boolean = false
): Record<string, any> {
  const tools = (options as any)?.tools;
  const reasoning = isReasoningModel(model);
  // Reasoning models often reject temperature entirely, or require it to be 1. 
  // Safest to strictly omit it if it's a reasoning model, unless explicitly needed.
  const temperature = reasoning ? undefined : options?.temperature ?? 0.2;

  const body: Record<string, any> = {
    model,
    messages,
    max_completion_tokens: maxTokens, // Modern standard replacing max_tokens
    stream
  };

  if (temperature !== undefined) {
    body.temperature = temperature;
  }

  // Reasoning Effort (e.g. 'low', 'medium', 'high')
  if (options?.reasoning?.effort) {
    body.reasoning_effort = options.reasoning.effort;
  }

  // Tools
  if (tools && Array.isArray(tools)) {
    body.tools = tools;
    body.tool_choice = (options as any).functionCall === 'auto' ? 'auto' : undefined;
  }

  return body;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// --- Adapter Implementation ---

export function createGPTAdapter(): AIProviderAdapter {
  const apiKey = process.env.OPENAI_API_KEY || '';
  const baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  // Default to gpt-5-mini if not set, as it is the most balanced current model
  const defaultModel = process.env.OPENAI_MODEL || 'gpt-5-mini';

  let geminiAdapter: AIProviderAdapter | null = null;
  const getGeminiAdapter = (): AIProviderAdapter => {
    if (!geminiAdapter) geminiAdapter = createGeminiAdapter();
    return geminiAdapter;
  };

  return {
    async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
      const model = options?.model || defaultModel;
      const requestedMaxTokens = options?.maxTokens ?? 4000;
      const tools = (options as any)?.tools;

      // 1. Calculate Tokens
      const tokenCalc = calculateSafeMaxTokens(model, messages, requestedMaxTokens, tools);
      const safeMaxTokens = tokenCalc.safeMaxTokens;

      if (safeMaxTokens <= 0) {
        logger.error('❌ No headroom for completion tokens:', { model, ...tokenCalc });
        throw new Error(`Prompt tokens (${tokenCalc.promptTokens}) exceed available context window.`);
      }

      // 2. Retry Loop
      const MAX_RETRIES = 3;
      const INITIAL_BACKOFF_MS = 1000;
      let lastError: Error | null = null;
      let lastResponse: ChatResponse | null = null;

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          // Adjust max tokens for retry if needed
          let currentMaxTokens = safeMaxTokens;
          if (attempt > 0 && lastResponse) {
            currentMaxTokens = Math.max(100, Math.floor(safeMaxTokens * 0.8));
          }

          const requestBody = buildRequestBody(model, messages, currentMaxTokens, options, false);

          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s fail-fast

          const res = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal as any
          }).finally(() => clearTimeout(timeoutId));

          if (!res.ok) {
            const errorText = await res.text();
            const error = new Error(`OpenAI chat failed: ${res.status} ${errorText}`);
            lastError = error;

            // Fail fast on client errors (4xx), except 429
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
              logger.error('❌ Client error, not retrying:', { status: res.status, errorText });
              throw error;
            }

            if (attempt < MAX_RETRIES) {
              const backoffMs = INITIAL_BACKOFF_MS * Math.pow(2, attempt) + Math.random() * 500;
              logger.warn(`⚠️ Request failed (attempt ${attempt + 1}), retrying in ${Math.round(backoffMs)}ms...`);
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

          // Retry on Truncation or Empty - if we still have retries
          if ((isTruncated || isEmpty) && attempt < MAX_RETRIES) {
            const backoffMs = INITIAL_BACKOFF_MS * Math.pow(2, attempt);
            await sleep(backoffMs);
            continue;
          }

          // Fallback to Gemini if totally empty after retries
          if (isEmpty) {
            logger.error('❌ Empty response from OpenAI, failing over to Gemini...');
            try {
              return await getGeminiAdapter().chat(messages, { ...options, model: 'gemini-2.0-flash' });
            } catch (fallbackError: any) {
              logger.error(`❌ Gemini fallback failed: ${fallbackError.message}`);
              responseText = '[Failed to generate response]';
            }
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
          // If we exhausted retries (or had a fatal error on the last retry), fallback
          if (attempt === MAX_RETRIES) {
            logger.error(`❌ OpenAI exhausted. Switching to Gemini Fallback.`);
            try {
              return await getGeminiAdapter().chat(messages, { ...options, model: 'gemini-2.0-flash' });
            } catch (fbError: any) {
              throw new Error(`OpenAI and Gemini Fallback both failed. Last error: ${fbError.message}`);
            }
          }
          if (attempt < MAX_RETRIES) {
            await sleep(INITIAL_BACKOFF_MS * Math.pow(2, attempt));
          }
        }
      }
      throw lastError || new Error('Unexpected error in chat retry loop');
    },

    async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
      const model = options?.model || defaultModel;
      const requestedMaxTokens = options?.maxTokens ?? 4000;
      const tools = (options as any)?.tools;

      const tokenCalc = calculateSafeMaxTokens(model, messages, requestedMaxTokens, tools);
      const safeMaxTokens = tokenCalc.safeMaxTokens;

      if (safeMaxTokens <= 0) {
        throw new Error(`Prompt tokens exceed available context window.`);
      }

      const requestBody = buildRequestBody(model, messages, safeMaxTokens, options, true);

      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok || !res.body) {
        throw new Error(`OpenAI stream failed: ${res.status} ${await res.text()}`);
      }

      const reader = res.body.getReader();
      const nodeStream = new Readable({ read() { } });

      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            nodeStream.push(Buffer.from(value));
          }
          nodeStream.push(null);
        } catch (err) {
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
        throw new Error(`OpenAI embeddings failed: ${res.status} ${await res.text()}`);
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
