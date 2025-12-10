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
      
      try {
        // Get next available API key (will wait if all keys are at rate limit)
        const apiKey = await keyPool.getKeyWithWait();
        const genAI = new GoogleGenerativeAI(apiKey);

        logger.info('🔍 Gemini API Request Debug:', {
          model,
          messageCount: messages.length,
          keyPoolSize: keyPool.getKeyCount(),
          firstMessage: messages[0],
          lastMessage: messages[messages.length - 1],
          responseMimeType: options?.response_mime_type  // ✅ Log if JSON mode requested
        });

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

        const response = await Promise.race([apiCall, timeoutPromise]);

        const responseText = response.response.text();
        
        // ✅ Check if response was truncated
        const candidates = (response.response as any).candidates;
        const finishReason = candidates?.[0]?.finishReason;
        
        logger.info('🔍 Gemini API Response Debug:', {
          model: model,
          hasContent: !!responseText,
          contentLength: responseText.length,
          contentPreview: responseText.substring(0, 100) || 'NO CONTENT',
          finishReason: finishReason,  // ✅ STOP, MAX_TOKENS, SAFETY, etc.
          wasTruncated: finishReason === 'MAX_TOKENS' || finishReason === 'max_tokens'
        });
        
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

        // Ensure response matches ChatResponse interface exactly
        return {
          text: responseText,
          model: model,
          usage,
          raw: response.response
        };
      } catch (error: any) {
        logger.error('❌ Gemini chat failed:', {
          error: error.message || String(error),
          isTimeout: error.message?.includes('timeout'),
          messageCount: messages.length,
          model
        });
        
        // Distinguish timeout errors
        if (error.message?.includes('timeout')) {
          throw new Error(`Gemini API request timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
        }
        
        throw new Error(`Gemini chat failed: ${error.message || 'Unknown error'}`);
      }
    },

    async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
      // If a GPT model name is provided, ignore it and use Gemini default
      let model = options?.model || defaultModel;
      if (model.startsWith('gpt-')) {
        logger.warn(`⚠️ GPT model name "${model}" provided to Gemini adapter, using default: ${defaultModel}`);
        model = defaultModel;
      }
      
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
          logger.info(`🔧 Gemini (stream): responseMimeType SET to "${options.response_mime_type}"`);
        }
        
        logger.info('🔧 Gemini final generation config (stream):', JSON.stringify(generationConfig));

        // Smart history selection based on tokens
        const lastMessage = geminiMessages[geminiMessages.length - 1];
        const currentMessageTokens = countTokens(lastMessage.parts[0]?.text || '');
        const { history, useChatSession, reason, stats } = selectOptimalHistory(
          geminiMessages,
          currentMessageTokens,
          model
        );

        logger.info('📊 Gemini history selection (stream):', {
          totalMessages: geminiMessages.length,
          selectedHistoryMessages: history.length,
          useChatSession,
          reason,
          currentMessageTokens: stats.currentMessageTokens,
          estimatedHistoryTokens: stats.estimatedHistoryTokens,
          totalPayloadTokens: stats.totalPayloadTokens
        });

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
            logger.error('❌ Gemini stream error:', {
              error: err.message || String(err),
              isTimeout: err.message?.includes('timeout'),
              messageCount: messages.length,
              model
            });
            nodeStream.destroy(err as Error);
          }
        })();

        return nodeStream;
      } catch (error: any) {
        logger.error('❌ Gemini stream failed:', {
          error: error.message || String(error),
          isTimeout: error.message?.includes('timeout'),
          messageCount: messages.length,
          model
        });
        
        // Distinguish timeout errors
        if (error.message?.includes('timeout')) {
          throw new Error(`Gemini API stream initialization timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
        }
        
        throw new Error(`Gemini stream failed: ${error.message || 'Unknown error'}`);
      }
    },

    async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
      // Embeddings are not supported for Gemini. Use GPT adapter for embeddings.
      throw new Error('Embeddings are not supported for Gemini. Use GPT adapter for embeddings.');
    }
  };
}
