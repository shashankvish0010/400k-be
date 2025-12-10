/**
 * Claude Adapter
 * 
 * Handles all Anthropic Claude API interactions including Claude 4.5 Sonnet
 */

import { Readable } from 'stream';
import Anthropic from '@anthropic-ai/sdk';
import {
  AIProviderAdapter,
  ChatMessage,
  ChatRequestOptions,
  ChatResponse,
  EmbeddingOptions,
  EmbeddingResult,
} from '../../services/aiService';
import logger from '../../utils/logger';
import { getClaudeKeyManager } from '../../utils/claudeKeyManager';

/**
 * Convert ChatMessage format to Claude format
 */
function convertMessagesToClaudeFormat(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const claudeMessages: Anthropic.MessageParam[] = [];
  
  for (const msg of messages) {
    if (msg.role === 'system') {
      // System messages are handled separately in Claude
      continue;
    } else if (msg.role === 'assistant') {
      claudeMessages.push({
        role: 'assistant',
        content: msg.content
      });
    } else if (msg.role === 'user') {
      claudeMessages.push({
        role: 'user',
        content: msg.content
      });
    }
  }
  
  return claudeMessages;
}

/**
 * Extract system prompt from messages
 */
function extractSystemPrompt(messages: ChatMessage[]): string | undefined {
  const systemMessage = messages.find(msg => msg.role === 'system');
  return systemMessage?.content;
}

/**
 * Check if prompt caching should be enabled
 * Claude automatically caches prompts, but we can optimize by ensuring consistent system prompts
 */
function shouldUsePromptCaching(systemPrompt?: string): boolean {
  // Enable prompt caching for common system prompts (reused across requests)
  if (!systemPrompt) return false;
  
  // Common system prompts that benefit from caching
  const cacheablePrompts = [
    'You are a specialized document analysis agent',
    'You are a master coordinator agent',
    'You are a professional translator'
  ];
  
  return cacheablePrompts.some(prompt => systemPrompt.includes(prompt));
}

/**
 * Create Claude Adapter
 * Implements AIProviderAdapter for Anthropic Claude API
 * Supports multiple API keys with automatic rotation and rate limit handling
 */
export function createClaudeAdapter(): AIProviderAdapter {
  const keyManager = getClaudeKeyManager();
  const defaultModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-5';
  
  // Configurable timeout - long enough for complex RAG, but catches network issues
  // Default: 150 seconds (2.5 min) - well under typical network/proxy timeouts
  const requestTimeout = parseInt(process.env.CLAUDE_REQUEST_TIMEOUT || '150000');
  
  // Get initial key (will be rotated per request)
  const initialKey = keyManager.getNextKey();
  if (!initialKey) {
    throw new Error('No Claude API keys available. Set CLAUDE_API_KEY or CLAUDE_API_KEYS in environment variables.');
  }
  
  // Create client with initial key (will be recreated per request if using multiple keys)
  let currentClient = new Anthropic({
    apiKey: initialKey,
    timeout: requestTimeout,
  });

  // Helper to get or create client with current key
  const getClient = (): Anthropic => {
    const currentKey = keyManager.getNextKey();
    if (!currentKey) {
      throw new Error('No available Claude API keys. All keys may be rate limited.');
    }
    
    // Only recreate client if key changed (for single key, this is optimized)
    if (currentKey !== initialKey || !currentClient) {
      currentClient = new Anthropic({
        apiKey: currentKey,
        timeout: requestTimeout,
      });
    }
    
    return currentClient;
  };

  // Helper function for chat that can be called recursively for retries
  const chatWithRetry = async (
    messages: ChatMessage[], 
    options?: ChatRequestOptions,
    retryCount: number = 0
  ): Promise<ChatResponse> => {
    // If a GPT or Gemini model name is provided, ignore it and use Claude default
    let model = options?.model || defaultModel;
    if (model.startsWith('gpt-') || model.startsWith('gemini-')) {
      logger.warn(`⚠️ Non-Claude model name "${model}" provided to Claude adapter, using default: ${defaultModel}`);
      model = defaultModel;
    }
    
    // Get client with current key (rotates if multiple keys available)
    const client = getClient();
    const currentKey = keyManager.getNextKey();
    if (!currentKey) {
      throw new Error('No available Claude API keys. All keys may be rate limited.');
    }

    try {
        logger.info('🔍 Claude API Request Debug:', {
          model,
          messageCount: messages.length,
          keyId: currentKey.substring(currentKey.length - 8), // Last 8 chars for logging
          firstMessage: messages[0],
          lastMessage: messages[messages.length - 1]
        });

        // Extract system message and convert messages
        const systemPrompt = extractSystemPrompt(messages);
        const claudeMessages = convertMessagesToClaudeFormat(messages);

        // Build request parameters
        const requestParams: Anthropic.MessageCreateParams = {
          model: model as any,
          max_tokens: options?.maxTokens || 4096,
          messages: claudeMessages,
        };

        // Add system message if present (Claude automatically caches this for prompt caching)
        if (systemPrompt) {
          requestParams.system = systemPrompt;
          // Note: Claude API automatically caches system prompts when they're identical
          // This provides up to 90% cost reduction on cached portions
          // No explicit cache_control needed - handled automatically by API
        }

        // Add temperature if provided
        if (options?.temperature !== undefined) {
          requestParams.temperature = options.temperature;
        }
        
        // Log prompt caching benefit if applicable
        if (systemPrompt && shouldUsePromptCaching(systemPrompt)) {
          logger.debug('💾 Prompt caching enabled (automatic) - system prompt will be cached by Claude API');
        }

        // Create timeout promise
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(new Error(`Claude API request timeout after ${requestTimeout}ms`));
          }, requestTimeout);
        });

        // Make API call with timeout
        const apiCall = client.messages.create(requestParams);
        const response = await Promise.race([apiCall, timeoutPromise]);
        
        // Record success with token usage
        if (response.usage) {
          keyManager.recordSuccess(
            currentKey,
            response.usage.input_tokens,
            response.usage.output_tokens
          );
        }

        // Extract text from response
        // Claude returns content as an array, typically with text blocks
        let responseText = '';
        if (response.content && Array.isArray(response.content)) {
          for (const block of response.content) {
            if (block.type === 'text') {
              responseText += block.text;
            }
          }
        }
        
        logger.info('🔍 Claude API Response Debug:', {
          model: response.model,
          hasContent: !!responseText,
          contentLength: responseText.length,
          contentPreview: responseText.substring(0, 100) || 'NO CONTENT'
        });

        // Extract usage information
        const usage = response.usage ? {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          totalTokens: response.usage.input_tokens + response.usage.output_tokens
        } : undefined;

        // Ensure response matches ChatResponse interface exactly
        return {
          text: responseText,
          model: response.model,
          usage,
          raw: response
        };
      } catch (error: any) {
        // Record error in key manager
        if (currentKey) {
          keyManager.recordError(currentKey, error);
        }

        logger.error('❌ Claude chat failed:', {
          error: error.message || String(error),
          isTimeout: error.message?.includes('timeout'),
          isRateLimit: error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit'),
          messageCount: messages.length,
          model,
          keyId: currentKey?.substring(currentKey.length - 8)
        });
        
        // Check for rate limit error and extract reset time from headers if available
        if (error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit')) {
          // Try to extract reset time from error response
          const resetAfter = error?.error?.retry_after_seconds || 60;
          if (currentKey) {
            keyManager.recordRateLimitError(currentKey, resetAfter);
          }
          
          // Try next key if available (only retry once to avoid infinite loop)
          if (retryCount < 1) {
            const nextKey = keyManager.getNextKey();
            if (nextKey && nextKey !== currentKey) {
              logger.info(`🔄 Retrying with next available key after rate limit error (retry ${retryCount + 1})`);
              return chatWithRetry(messages, options, retryCount + 1);
            }
          }
        }
        
        // Distinguish timeout errors
        if (error.message?.includes('timeout')) {
          throw new Error(`Claude API request timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
        }
        
        throw new Error(`Claude chat failed: ${error.message || 'Unknown error'}`);
      }
    };

  // Helper function for chatStream with retry logic
  const chatStreamWithRetry = async (
    messages: ChatMessage[], 
    options?: ChatRequestOptions,
    retryCount: number = 0
  ): Promise<Readable> => {
      // If a GPT or Gemini model name is provided, ignore it and use Claude default
      let model = options?.model || defaultModel;
      if (model.startsWith('gpt-') || model.startsWith('gemini-')) {
        logger.warn(`⚠️ Non-Claude model name "${model}" provided to Claude adapter, using default: ${defaultModel}`);
        model = defaultModel;
      }
      
      // Get client with current key
      const client = getClient();
      const currentKey = keyManager.getNextKey();
      if (!currentKey) {
        throw new Error('No available Claude API keys. All keys may be rate limited.');
      }
      
      try {
        // Extract system message and convert messages
        const systemPrompt = extractSystemPrompt(messages);
        const claudeMessages = convertMessagesToClaudeFormat(messages);

        // Build request parameters
        const requestParams: Anthropic.MessageStreamParams = {
          model: model as any,
          max_tokens: options?.maxTokens || 4096,
          messages: claudeMessages,
          stream: true,
        };

        // Add system message if present
        if (systemPrompt) {
          requestParams.system = systemPrompt;
        }

        // Add temperature if provided
        if (options?.temperature !== undefined) {
          requestParams.temperature = options.temperature;
        }

        // Start streaming
        const nodeStream = new Readable({
          read() {}
        });

        // Create timeout promise for initial API call
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(new Error(`Claude API stream initialization timeout after ${requestTimeout}ms`));
          }, requestTimeout);
        });

        (async () => {
          try {
            // Wrap initial API call with timeout
            const streamInitCall = client.messages.stream(requestParams);
            const stream = await Promise.race([Promise.resolve(streamInitCall), timeoutPromise]);
            
            // Track token usage (approximate for streaming)
            let inputTokens = 0;
            let outputTokens = 0;

            // Process stream events
            for await (const event of stream) {
              if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                // Push text delta to stream
                const text = event.delta.text;
                if (text) {
                  nodeStream.push(Buffer.from(text, 'utf-8'));
                  // Approximate output tokens (rough estimate: 4 chars per token)
                  outputTokens += Math.ceil(text.length / 4);
                }
              } else if (event.type === 'message_start' && event.message.usage) {
                // Capture usage info if available
                inputTokens = event.message.usage.input_tokens || 0;
              } else if (event.type === 'message_stop') {
                // Stream complete - record success
                if (inputTokens > 0 || outputTokens > 0) {
                  keyManager.recordSuccess(currentKey, inputTokens, outputTokens);
                }
                nodeStream.push(null);
                break;
              }
            }
          } catch (err: any) {
            // Record error
            if (currentKey) {
              keyManager.recordError(currentKey, err);
            }
            
            logger.error('❌ Claude stream error:', {
              error: err.message || String(err),
              isTimeout: err.message?.includes('timeout'),
              isRateLimit: err?.error?.type === 'rate_limit_error' || err?.message?.includes('rate limit'),
              messageCount: messages.length,
              model,
              keyId: currentKey?.substring(currentKey.length - 8)
            });
            nodeStream.destroy(err as Error);
          }
        })();

        return nodeStream;
      } catch (error: any) {
        // Record error
        if (currentKey) {
          keyManager.recordError(currentKey, error);
        }
        
        logger.error('❌ Claude stream failed:', {
          error: error.message || String(error),
          isTimeout: error.message?.includes('timeout'),
          isRateLimit: error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit'),
          messageCount: messages.length,
          model,
          keyId: currentKey?.substring(currentKey.length - 8)
        });
        
        // Check for rate limit and try next key
        if (error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit')) {
          const resetAfter = error?.error?.retry_after_seconds || 60;
          if (currentKey) {
            keyManager.recordRateLimitError(currentKey, resetAfter);
          }
          
          // Try next key if available (only retry once)
          if (retryCount < 1) {
            const nextKey = keyManager.getNextKey();
            if (nextKey && nextKey !== currentKey) {
              logger.info(`🔄 Retrying stream with next available key after rate limit error (retry ${retryCount + 1})`);
              return chatStreamWithRetry(messages, options, retryCount + 1);
            }
          }
        }
        
        // Distinguish timeout errors
        if (error.message?.includes('timeout')) {
          throw new Error(`Claude API stream initialization timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
        }
        
        throw new Error(`Claude stream failed: ${error.message || 'Unknown error'}`);
      }
  };

  return {
    async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
      return chatWithRetry(messages, options, 0);
    },

    async chatStream(
      messages: ChatMessage[], 
      options?: ChatRequestOptions
    ): Promise<Readable> {
      return chatStreamWithRetry(messages, options, 0);
    },

    async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
      // Embeddings are not supported for Claude. Use GPT adapter for embeddings.
      throw new Error('Embeddings are not supported for Claude. Use GPT adapter for embeddings.');
    }
  };
}

