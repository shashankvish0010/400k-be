/**
 * MiniMax Adapter
 * 
 * Handles Anthropic-compatible API interactions for MiniMax models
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
import { getMinimaxKeyManager } from '../../utils/minimaxKeyManager';

/**
 * Convert ChatMessage format to Anthropic format
 */
function convertMessagesToAnthropicFormat(messages: ChatMessage[]): Anthropic.MessageParam[] {
    const anthropicMessages: Anthropic.MessageParam[] = [];

    for (const msg of messages) {
        if (msg.role === 'system') {
            // System messages are handled separately
            continue;
        } else if (msg.role === 'assistant') {
            anthropicMessages.push({
                role: 'assistant',
                content: msg.content
            });
        } else if (msg.role === 'user') {
            anthropicMessages.push({
                role: 'user',
                content: msg.content
            });
        }
    }

    return anthropicMessages;
}

/**
 * Extract system prompt from messages
 */
function extractSystemPrompt(messages: ChatMessage[]): string | undefined {
    const systemMessage = messages.find(msg => msg.role === 'system');
    return systemMessage?.content;
}

/**
 * Create MiniMax Adapter
 * Implements AIProviderAdapter for MiniMax (which is compatible with Anthropic SDK)
 */
export function createMinimaxAdapter(): AIProviderAdapter {
    const keyManager = getMinimaxKeyManager();
    const defaultModel = process.env.MINIMAX_MODEL || 'abab6.5s-chat';

    // Configurable timeout
    const requestTimeout = parseInt(process.env.MINIMAX_REQUEST_TIMEOUT || '300000');

    const initialKey = keyManager.getNextKey();
    if (!initialKey) {
        throw new Error('No MiniMax API keys available. Set MINIMAX_API_KEY or MINIMAX_API_KEYS in environment variables.');
    }

    // Internal cache client, rotate per-request if keys differ
    let currentClient = new Anthropic({
        apiKey: initialKey,
        baseURL: process.env.MINIMAX_BASE_URL || 'https://api.minimax.io/anthropic',
        timeout: requestTimeout,
    });

    const getClient = (): Anthropic => {
        const currentKey = keyManager.getNextKey();
        if (!currentKey) {
            throw new Error('No available MiniMax API keys. All keys may be rate limited.');
        }

        if (currentKey !== initialKey || !currentClient) {
            currentClient = new Anthropic({
                apiKey: currentKey,
                baseURL: process.env.MINIMAX_BASE_URL || 'https://api.minimax.io/anthropic',
                timeout: requestTimeout,
            });
        }

        return currentClient;
    };

    /**
     * Helper function for chat that handles retrying on rate limit (exponential backoff / key rotation)
     */
    const chatWithRetry = async (
        messages: ChatMessage[],
        options?: ChatRequestOptions,
        retryCount: number = 0
    ): Promise<ChatResponse> => {
        let model = options?.model || defaultModel;

        const client = getClient();
        const currentKey = keyManager.getNextKey();
        if (!currentKey) {
            throw new Error('No available MiniMax API keys. All keys may be rate limited.');
        }

        try {
            logger.info('🔍 MiniMax API Request Debug:', {
                model,
                messageCount: messages.length,
                keyId: currentKey.substring(currentKey.length - 8),
                firstMessage: messages[0],
                lastMessage: messages[messages.length - 1]
            });

            const systemPrompt = extractSystemPrompt(messages);
            const anthropicMessages = convertMessagesToAnthropicFormat(messages);

            const requestParams: Anthropic.MessageCreateParams = {
                model: model as any,
                max_tokens: options?.maxTokens || 4096,
                messages: anthropicMessages,
            };

            if (systemPrompt) {
                requestParams.system = systemPrompt;
            }

            if (options?.temperature !== undefined) {
                requestParams.temperature = options.temperature;
            }

            const timeoutPromise = new Promise<never>((_, reject) => {
                setTimeout(() => {
                    reject(new Error(`MiniMax API request timeout after ${requestTimeout}ms`));
                }, requestTimeout);
            });

            const apiCall = client.messages.create(requestParams);
            const response = await Promise.race([apiCall, timeoutPromise]);

            if (response.usage) {
                keyManager.recordSuccess(
                    currentKey,
                    response.usage.input_tokens || 0,
                    response.usage.output_tokens || 0
                );
            }

            let responseText = '';
            if (response.content && Array.isArray(response.content)) {
                for (const block of response.content) {
                    if (block.type === 'text') {
                        responseText += block.text;
                    }
                }
            }

            logger.info('🔍 MiniMax API Response Debug:', {
                model: response.model,
                hasContent: !!responseText,
                contentLength: responseText.length,
                contentPreview: responseText.substring(0, 100) || 'NO CONTENT'
            });

            const usage = response.usage ? {
                inputTokens: response.usage.input_tokens || 0,
                outputTokens: response.usage.output_tokens || 0,
                totalTokens: (response.usage.input_tokens || 0) + (response.usage.output_tokens || 0)
            } : undefined;

            return {
                text: responseText,
                model: response.model,
                usage,
                raw: response
            };
        } catch (error: any) {
            if (currentKey) {
                keyManager.recordError(currentKey, error);
            }

            logger.error('❌ MiniMax chat failed:', {
                error: error.message || String(error),
                isTimeout: error.message?.includes('timeout'),
                isRateLimit: error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit') || error?.message?.includes('429'),
                messageCount: messages.length,
                model,
                keyId: currentKey?.substring(currentKey.length - 8)
            });

            if (error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit') || error?.message?.includes('429')) {
                const resetAfter = error?.error?.retry_after_seconds || 60;
                if (currentKey) {
                    keyManager.recordRateLimitError(currentKey, resetAfter);
                }

                // Exponential backoff
                if (retryCount < 3) {
                    const nextKey = keyManager.getNextKey();
                    const waitTime = Math.pow(2, retryCount) * 1000; // 1s, 2s, 4s

                    if (nextKey && nextKey !== currentKey) {
                        logger.info(`🔄 Retrying with next available key after rate limit error (retry ${retryCount + 1})`);
                        return chatWithRetry(messages, options, retryCount + 1);
                    } else {
                        logger.warn(`⏳ All MiniMax keys at limit. Backing off for ${waitTime}ms before retry ${retryCount + 1}`);
                        await new Promise(resolve => setTimeout(resolve, waitTime));
                        return chatWithRetry(messages, options, retryCount + 1);
                    }
                }
            }

            if (error.message?.includes('timeout')) {
                throw new Error(`MiniMax API request timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
            }

            throw new Error(`MiniMax chat failed: ${error.message || 'Unknown error'}`);
        }
    };

    /**
     * Helper function for chatStream with retry logic
     */
    const chatStreamWithRetry = async (
        messages: ChatMessage[],
        options?: ChatRequestOptions,
        retryCount: number = 0
    ): Promise<Readable> => {
        let model = options?.model || defaultModel;

        const client = getClient();
        const currentKey = keyManager.getNextKey();
        if (!currentKey) {
            throw new Error('No available MiniMax API keys. All keys may be rate limited.');
        }

        try {
            const systemPrompt = extractSystemPrompt(messages);
            const anthropicMessages = convertMessagesToAnthropicFormat(messages);

            const requestParams: Anthropic.MessageStreamParams = {
                model: model as any,
                max_tokens: options?.maxTokens || 4096,
                messages: anthropicMessages,
                stream: true,
            };

            if (systemPrompt) {
                requestParams.system = systemPrompt;
            }

            if (options?.temperature !== undefined) {
                requestParams.temperature = options.temperature;
            }

            const nodeStream = new Readable({
                read() { }
            });

            const timeoutPromise = new Promise<never>((_, reject) => {
                setTimeout(() => {
                    reject(new Error(`MiniMax API stream initialization timeout after ${requestTimeout}ms`));
                }, requestTimeout);
            });

            (async () => {
                try {
                    const streamInitCall = client.messages.stream(requestParams);
                    const stream = await Promise.race([Promise.resolve(streamInitCall), timeoutPromise]);

                    let inputTokens = 0;
                    let outputTokens = 0;

                    for await (const event of stream) {
                        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                            const text = event.delta.text;
                            if (text) {
                                nodeStream.push(Buffer.from(text, 'utf-8'));
                                outputTokens += Math.ceil(text.length / 4);
                            }
                        } else if (event.type === 'message_start' && event.message.usage) {
                            inputTokens = event.message.usage.input_tokens || 0;
                        } else if (event.type === 'message_stop') {
                            if (inputTokens > 0 || outputTokens > 0) {
                                keyManager.recordSuccess(currentKey, inputTokens, outputTokens);
                            }
                            nodeStream.push(null);
                            break;
                        }
                    }
                } catch (err: any) {
                    if (currentKey) {
                        keyManager.recordError(currentKey, err);
                    }

                    logger.error('❌ MiniMax stream error:', {
                        error: err.message || String(err),
                        isTimeout: err.message?.includes('timeout'),
                        isRateLimit: err?.error?.type === 'rate_limit_error' || err?.message?.includes('rate limit') || err?.message?.includes('429'),
                        messageCount: messages.length,
                        model,
                        keyId: currentKey?.substring(currentKey.length - 8)
                    });
                    nodeStream.destroy(err as Error);
                }
            })();

            return nodeStream;
        } catch (error: any) {
            if (currentKey) {
                keyManager.recordError(currentKey, error);
            }

            logger.error('❌ MiniMax stream failed:', {
                error: error.message || String(error),
                isTimeout: error.message?.includes('timeout'),
                isRateLimit: error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit') || error?.message?.includes('429'),
                messageCount: messages.length,
                model,
                keyId: currentKey?.substring(currentKey.length - 8)
            });

            if (error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit') || error?.message?.includes('429')) {
                const resetAfter = error?.error?.retry_after_seconds || 60;
                if (currentKey) {
                    keyManager.recordRateLimitError(currentKey, resetAfter);
                }

                if (retryCount < 3) {
                    const nextKey = keyManager.getNextKey();
                    const waitTime = Math.pow(2, retryCount) * 1000;

                    if (nextKey && nextKey !== currentKey) {
                        logger.info(`🔄 Retrying stream with next available key after rate limit error (retry ${retryCount + 1})`);
                        return chatStreamWithRetry(messages, options, retryCount + 1);
                    } else {
                        logger.warn(`⏳ All MiniMax keys at limit. Backing off for ${waitTime}ms before stream retry ${retryCount + 1}`);
                        await new Promise(resolve => setTimeout(resolve, waitTime));
                        return chatStreamWithRetry(messages, options, retryCount + 1);
                    }
                }
            }

            if (error.message?.includes('timeout')) {
                throw new Error(`MiniMax API stream initialization timeout after ${requestTimeout}ms. The request may be too large or the API is slow.`);
            }

            throw new Error(`MiniMax stream failed: ${error.message || 'Unknown error'}`);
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
            throw new Error('Embeddings are not specifically implemented for MiniMax. Use GPT adapter for embeddings.');
        }
    };
}
