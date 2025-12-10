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

/**
 * Create GPT/OpenAI Adapter
 * Compatible with OpenAI API and Azure OpenAI via environment configuration
 */
export function createGPTAdapter(): AIProviderAdapter {
  const apiKey = process.env.OPENAI_API_KEY || '';
  const baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  const defaultModel = process.env.OPENAI_MODEL || 'gpt-5.1';

  return {
    async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
      const model = options?.model || defaultModel;
      const temperature = model === 'gpt-5-nano' ? undefined : options?.temperature ?? 0.2;
      const maxTokens = options?.maxTokens ?? 2000;
      const useCompletionTokens = model.startsWith('gpt-5');
      const supportsAdvancedControls = model.includes('gpt-5-nano');

      const requestBody: Record<string, any> = {
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(useCompletionTokens
          ? { max_completion_tokens: maxTokens }
          : { max_tokens: maxTokens }
        ),
      };

      if (supportsAdvancedControls && options?.reasoning) {
        requestBody.reasoning = options.reasoning;
      }
      if (supportsAdvancedControls && options?.text) {
        requestBody.text = options.text;
      }

      // Add function calling support (tools)
      if ((options as any)?.tools && Array.isArray((options as any).tools)) {
        requestBody.tools = (options as any).tools;
        requestBody.tool_choice = (options as any).functionCall === 'auto' ? 'auto' : undefined;
      }

      logger.info('🔍 OpenAI API Request Debug:', {
        model,
        baseUrl,
        requestBody,
        messageCount: messages.length,
        firstMessage: messages[0],
        lastMessage: messages[messages.length - 1]
      });
      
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
        throw new Error(`OpenAI chat failed: ${res.status} ${errorText}`);
      }
      const json: any = await res.json();
      logger.info('🔍 OpenAI API Response Debug:', {
        model: json.model,
        choicesCount: json.choices?.length || 0,
        firstChoice: json.choices?.[0],
        usage: json.usage,
        hasContent: !!json.choices?.[0]?.message?.content,
        contentLength: json.choices?.[0]?.message?.content?.length || 0,
        contentPreview: json.choices?.[0]?.message?.content?.substring(0, 100) || 'NO CONTENT'
      });
      
      const choice = json.choices?.[0];
      let responseText = choice?.message?.content ?? '';
      
      if (!responseText || responseText.trim().length === 0) {
        logger.warn('⚠️ Empty response from OpenAI API:', {
          model: json.model,
          choice: choice,
          hasChoices: json.choices?.length > 0,
          finishReason: choice?.finish_reason,
          usage: json.usage,
          messageCount: messages.length,
          lastMessagePreview: messages[messages.length - 1]?.content?.substring(0, 200),
          fullResponse: json
        });
        
        // Log potential causes
        if (choice?.finish_reason === 'length') {
          logger.warn('⚠️ Response truncated due to max_tokens limit');
        } else if (choice?.finish_reason === 'content_filter') {
          logger.warn('⚠️ Response filtered by content filter');
        } else if (choice?.finish_reason === 'stop') {
          logger.warn('⚠️ Response stopped early (unusual for empty response)');
        }
        
        // Return a minimal response to prevent downstream errors
        // The caller should handle retries if needed
        responseText = '[Empty response from API]';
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
    },

    async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
      const model = options?.model || defaultModel;
      const temperature = model === 'gpt-5-nano' ? undefined : options?.temperature ?? 0.2;
      const maxTokens = options?.maxTokens ?? 2000;
      const useCompletionTokens = model.startsWith('gpt-5');
      const supportsAdvancedControls = model.includes('gpt-5-nano');

      const requestBody: Record<string, any> = {
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(useCompletionTokens
          ? { max_completion_tokens: maxTokens }
          : { max_tokens: maxTokens }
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
          while (!done) {
            const result = await reader.read();
            done = result.done ?? false;
            if (result.value) nodeStream.push(Buffer.from(result.value));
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
      
      logger.info('🔗 OpenAI Adapter embed called:', {
        model,
        inputCount: inputs.length,
        inputLengths: inputs.map(i => i.length),
        totalCharacters: inputs.reduce((sum, i) => sum + i.length, 0),
        baseUrl
      });
      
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
      
      logger.info('📡 OpenAI Embeddings Response:', {
        status: res.status,
        statusText: res.statusText,
        ok: res.ok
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
      
      logger.info('✅ OpenAI Embeddings Success:', {
        resultCount: results.length,
        model: json.model ?? model,
        vectorDimensions: results[0]?.dimensions || 0,
        allVectorsValid: results.every(r => Array.isArray(r.vector) && r.vector.length > 0)
      });
      
      return Array.isArray(input) ? results : results[0];
    }
  };
}
