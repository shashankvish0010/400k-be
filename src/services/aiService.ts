import { Readable } from 'stream';
import { getAiClient, getCurrentClientType } from '../clients/aiClient';
import { buildRagMessages } from './helpers/ragHelpers';
import { buildSources, aggregateDocumentMatches } from './helpers/responseHelpers';
import { SearchResult } from './searchService';

type ChatMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatMessageRole;
  content: string;
}

export interface ChatRequestOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  // Optional operation type for hybrid model routing (Layer 1-2: OpenAI, Layer 3: Gemini)
  operation?: string;
  // Optional metadata for RAG and tracing
  metadata?: Record<string, string | number | boolean | null>;
  // Optional provider-specific controls (passed through when supported)
  reasoning?: {
    effort?: string;
  };
  text?: {
    verbosity?: string;
  };
  // Optional budget tracker for cost control
  budgetTracker?: import('../utils/budgetManager').RequestBudgetTracker;
  // ✅ Gemini-specific: Force JSON output
  response_mime_type?: 'application/json' | 'text/plain';
}

export interface EmbeddingOptions {
  model?: string;
  dimensions?: number;
}

export interface EmbeddingResult {
  vector: number[];
  model: string;
  dimensions: number;
}

export interface ImageAnalysisOptions {
  image: string; // base64 encoded image
  mimeType: string;
  prompt: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface DocumentSnippet {
  chunk_id: string;
  text: string;
  score?: number;
  page_number?: number;
  section_title?: string;
  clause_number?: string;
}

export interface DocumentMatch {
  doc_id?: string;
  original_file_name?: string;
  s3_url?: string;
  s3_key?: string;
  bestScore: number;
  totalMatches: number;
  pageNumbers: number[];
  topSnippets: DocumentSnippet[];
}

export interface ChatResponse {
  text: string;
  model: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  sources?: Array<{
    chunk_id: string;
    doc_id: string;
    original_file_name?: string;
    s3_url?: string;
    s3_key?: string;
    text: string;
    score: number;
    page_number?: number;
    section_title?: string;
    clause_number?: string;
    source_context?: string;
  }>;
  documentMatches?: DocumentMatch[];
  llmContextChunkIds?: string[];
  // Similar files found when no RAG context is available
  similarFiles?: Array<{
    name: string;
    objectKey: string;
    folderPath: string;
    size: number;
    lastModified: Date;
    contentType: string;
  }>;
  // Processing information when no context is found
  processingInfo?: {
    pendingCount: number;
    processingCount: number;
  };
  // Multi-loop RAG results categorization
  multiLoopResults?: {
    exactMatches: any[];
    relatedMatches: any[];
    similarDocuments: any[];
    totalCount: number;
    metadata?: {
      loop1Count: number;
      loop2Count: number;
      loop3Count: number;
      searchTime?: number;
    };
  };
  // Raw provider response for debugging if needed
  raw?: unknown;
}

export interface StreamingChunk {
  textDelta: string;
  done: boolean;
}

export interface AIProviderAdapter {
  chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse>;
  chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable>;
  embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]>;
}

// OpenAI adapter has been moved to clients/adapters/gptAdapter.ts

// Anthropic adapter configuration (function-based)
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1';
const ANTHROPIC_DEFAULT_MODEL = process.env.ANTHROPIC_MODEL || 'claude-3-haiku-20240307';

/**
 * Convert messages to Anthropic format (separate system and messages arrays)
 */
function toAnthropicMessages(messages: ChatMessage[]) {
  const systemMessages = messages.filter(m => m.role === 'system');
  const nonSystem = messages.filter(m => m.role !== 'system');
  const system = systemMessages.map(m => m.content).join('\n');
  const formatted = nonSystem.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
  return { system, formatted };
}

/**
 * Anthropic chat function
 */
async function anthropicChat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
  const model = options?.model || ANTHROPIC_DEFAULT_MODEL;
  const { system, formatted } = toAnthropicMessages(messages);
  const res = await fetch(`${ANTHROPIC_BASE_URL}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      system: system || undefined,
      messages: formatted,
      max_tokens: options?.maxTokens ?? 1024,
      temperature: options?.temperature ?? 0.2,
    }),
  });
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Anthropic chat failed: ${res.status} ${errorText}`);
  }
  const json: any = await res.json();
  const text = json.content?.[0]?.text || '';
  return { text, model: json.model ?? model, raw: json };
}

/**
 * Anthropic streaming chat function
 */
async function anthropicChatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
  const model = options?.model || ANTHROPIC_DEFAULT_MODEL;
  const { system, formatted } = toAnthropicMessages(messages);
  const res = await fetch(`${ANTHROPIC_BASE_URL}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      system: system || undefined,
      messages: formatted,
      max_tokens: options?.maxTokens ?? 1024,
      temperature: options?.temperature ?? 0.2,
      stream: true,
    }),
  });
  if (!res.ok || !res.body) {
    const errorText = await res.text();
    throw new Error(`Anthropic stream failed: ${res.status} ${errorText}`);
  }
  const reader = res.body.getReader();
  const nodeStream = new Readable({ read() {} });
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
}

/**
 * Anthropic embed function (falls back to GPT if available)
 */
async function anthropicEmbed(input: string | string[], _options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
  // Anthropic doesn't expose embeddings in general availability at time of writing.
  // Fallback to GPT embeddings if configured, else throw.
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    // Use centralized client factory to get GPT adapter for embeddings
    const gptClient = getAiClient();
    return gptClient.embed(input, _options);
  }
  throw new Error('Embeddings are not supported for Anthropic without GPT fallback');
}

/**
 * Create an Anthropic adapter object (function-based implementation)
 * Kept for backward compatibility if AI_PROVIDER=anthropic is used
 */
function createAnthropicAdapter(): AIProviderAdapter {
  return {
    chat: anthropicChat,
    chatStream: anthropicChatStream,
    embed: anthropicEmbed,
  };
}

// resolveAdapter has been replaced with getAiClient() from clients/aiClient.ts
// Keeping AnthropicAdapter for backward compatibility if AI_PROVIDER=anthropic is used

// RAG helpers
export interface RagContext {
  systemPrompt?: string;
  retrievedContexts?: Array<{ 
    id: string; 
    text: string; 
    score?: number; 
    metadata?: Record<string, any>;
    // Enhanced metadata for better context
    s3_url?: string;
    s3_key?: string;
    original_file_name?: string;
    page_number?: number;
    section_title?: string;
    doc_id?: string;
  }>;
  fullContext?: string; // Full context from hybrid approach (includes summaries)
}

import { SIMPLE_CHAT_SYSTEM_PROMPT } from '../prompts/chatPrompts';
import { RAG_SYSTEM_PROMPT } from '../prompts/ragPrompts';
import { callWithRetry } from '../utils/llmClient';
import { getDefaultModel } from '../utils/modelUtils';
import logger from '../utils/logger';

// buildRagMessages has been moved to services/helpers/ragHelpers.ts

// Module-level adapter instance (shared state)
let adapter: AIProviderAdapter | null = null;

/**
 * Get or initialize the adapter instance
 */
function getAdapter(): AIProviderAdapter {
  if (!adapter) {
    // Use centralized client factory
    // Fallback to Anthropic adapter if AI_PROVIDER=anthropic for backward compatibility
    const provider = (process.env.AI_PROVIDER || '').toLowerCase();
    if (provider === 'anthropic') {
      adapter = createAnthropicAdapter();
    } else {
      adapter = getAiClient();
    }
  }
  return adapter;
}

/**
 * Select adapter based on explicit model name (overrides AI_TYPE)
 * - gpt*   → OpenAI adapter
 * - claude → Anthropic adapter
 * - gemini → Gemini adapter
 * - otherwise → fall back to AI_TYPE-based adapter
 */
function getAdapterForModel(model?: string): AIProviderAdapter {
  const m = (model || '').toLowerCase();
  if (m.startsWith('gpt')) return getAiClient('gpt');
  if (m.includes('claude')) return getAiClient('claude');
  if (m.includes('gemini')) return getAiClient('gemini');
  return getAdapter();
}

/**
 * Determine if operation should force OpenAI (Layer 1-2: structured tasks)
 * Layer 1-2 operations: classification, extraction, entity-extraction, identifier-extraction,
 * party-extraction, translation, language-detection, query-analysis, task-planning, routing
 */
function shouldForceOpenAI(operation?: string): boolean {
  if (!operation) return false;
  const openAIOperations = [
    'classification',
    'extraction',
    'entity-extraction',
    'identifier-extraction',
    'party-extraction',
    'translation',
    'language-detection',
    'query-analysis',
    'task-planning',
    'routing'
  ];
  return openAIOperations.includes(operation.toLowerCase());
}

/**
 * Retry helper with exponential backoff for OpenAI Layer 1-2 operations
 */
async function retryOpenAICallWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  initialDelay: number = 1000
): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries - 1) {
        const delay = initialDelay * Math.pow(2, attempt);
        logger.warn(`⚠️ OpenAI call failed (attempt ${attempt + 1}/${maxRetries}), retrying in ${delay}ms...`, {
          error: error instanceof Error ? error.message : String(error)
        });
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError;
}

/**
 * Chat with messages
 * Automatically switches model based on token count:
 * - Tokens > 30k and <= 100k → GPT-5.1 (128k context)
 * - Tokens > 100k → Claude 4.5 Sonnet (200k context)
 * Works regardless of AI_TYPE setting (GPT, Gemini, or Claude)
 * Claude adapter automatically handles rate limits with backup API keys
 */
export async function chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
  // Hybrid model routing: Force OpenAI for Layer 1-2 operations (structured tasks)
  const operation = options?.operation || options?.metadata?.operation as string | undefined;
  const forceOpenAI = shouldForceOpenAI(operation);
  
  // Get model based on operation type
  let finalModel = options?.model;
  if (forceOpenAI) {
    // Force OpenAI for Layer 1-2 operations
    finalModel = process.env.OPENAI_MODEL || process.env.CLASSIFICATION_MODEL || process.env.OPENAI_TRANSLATION_MODEL || 'gpt-4o-mini';
    logger.info('🔵 Forcing OpenAI for Layer 1-2 operation:', {
      operation,
      model: finalModel
    });
  } else if (!finalModel) {
    // Default model selection (respects AI_TYPE)
    finalModel = getDefaultModel();
  }
  
  const adapterToUse = getAdapterForModel(finalModel);
  const finalOptions = { ...options, model: finalModel };
  
  logger.info('💬 Calling adapter.chat with:', {
    messageCount: messages.length,
    model: finalModel,
    adapterType: adapterToUse.constructor?.name || 'unknown',
    operation,
    forceOpenAI
  });
  
  // Budget enforcement: Check if call would exceed budget before making it
  if (options?.budgetTracker) {
    const { estimateTokensInMessages, estimateOutputTokens } = await import('../utils/budgetManager');
    const estimatedInputTokens = estimateTokensInMessages(messages);
    const estimatedOutputTokens = estimateOutputTokens(finalOptions.maxTokens);
    
    const budgetCheck = options.budgetTracker.canMakeCall(
      estimatedInputTokens,
      estimatedOutputTokens,
      finalOptions.model || 'gpt-5.1'
    );
    
    if (!budgetCheck.allowed) {
      logger.warn('🚫 LLM call blocked by budget:', {
        reason: budgetCheck.reason,
        estimatedCost: budgetCheck.estimatedCost,
        model: finalOptions.model
      });
      throw new Error(`Budget exceeded: ${budgetCheck.reason}`);
    }
    
    logger.debug('✅ Budget check passed:', {
      estimatedCost: budgetCheck.estimatedCost,
      estimatedInputTokens,
      estimatedOutputTokens
    });
  }
  
  // Hybrid routing: Retry OpenAI 2-3 times, then fallback to Gemini for Layer 1-2 operations
  if (forceOpenAI) {
    try {
      const { HYBRID_MODEL_CONFIG } = await import('../config/retrievalConfig');
      const maxRetries = HYBRID_MODEL_CONFIG.OPENAI_RETRY_COUNT || 3;
      
      const response = await retryOpenAICallWithBackoff(
        () => adapterToUse.chat(messages, finalOptions),
        maxRetries,
        1000
      );
      
      // Record actual usage in budget tracker
      if (options?.budgetTracker && response.usage) {
        const { calculateCostEstimateDetailed } = await import('./monitoringService');
        const actualCost = calculateCostEstimateDetailed(
          response.usage.inputTokens || 0,
          response.usage.outputTokens || 0,
          response.model
        );
        
        options.budgetTracker.recordCall(
          response.usage.inputTokens || 0,
          response.usage.outputTokens || 0,
          actualCost
        );
      }
      
      logger.info('✅ OpenAI Layer 1-2 operation successful:', {
        operation,
        responseLength: response.text.length,
        model: response.model
      });
      return response;
    } catch (error: any) {
      logger.warn('⚠️ OpenAI Layer 1-2 operation failed after retries, falling back to Gemini:', {
        operation,
        error: error instanceof Error ? error.message : String(error)
      });
      
      // Fallback to Gemini for Layer 1-2 operations if OpenAI fails
      const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
      const geminiClient = getAiClient('gemini');
      const fallbackOptions = { ...finalOptions, model: geminiModel };
      
      try {
        const fallbackResponse = await geminiClient.chat(messages, fallbackOptions);
        logger.info('✅ Gemini fallback successful for Layer 1-2 operation:', {
          operation,
          model: geminiModel
        });
        return fallbackResponse;
      } catch (fallbackError) {
        logger.error('❌ Both OpenAI and Gemini fallback failed for Layer 1-2 operation:', {
          operation,
          originalError: error instanceof Error ? error.message : String(error),
          fallbackError: fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
        });
        throw error; // Throw original error
      }
    }
  }
  
  // Standard flow for non-Layer 1-2 operations (or when forceOpenAI is false)
  try {
    const response = await adapterToUse.chat(messages, finalOptions);
    
    // Record actual usage in budget tracker
    if (options?.budgetTracker && response.usage) {
      const { calculateCostEstimateDetailed } = await import('./monitoringService');
      const actualCost = calculateCostEstimateDetailed(
        response.usage.inputTokens || 0,
        response.usage.outputTokens || 0,
        response.model
      );
      
      options.budgetTracker.recordCall(
        response.usage.inputTokens || 0,
        response.usage.outputTokens || 0,
        actualCost
      );
    }
    logger.info('✅ Adapter.chat successful:', {
      responseLength: response.text.length,
      model: response.model,
      hasUsage: !!response.usage,
      usedModel: finalOptions.model
    });
    return response;
  } catch (error: any) {
    logger.error('❌ Adapter.chat failed:', error);
    
    // Check if it's a Gemini quota/rate limit error and fallback to GPT
    const errorMessage = error?.message || String(error);
    const isGeminiQuotaError = errorMessage.includes('429') || 
                               errorMessage.includes('quota') || 
                               errorMessage.includes('rate limit') ||
                               errorMessage.includes('Too Many Requests');
    
    const currentClientType = getCurrentClientType();
    if (isGeminiQuotaError && currentClientType === 'gemini') {
      logger.warn('⚠️ Gemini quota exceeded, falling back to GPT');
      const gptClient = getAiClient('gpt');
      return await gptClient.chat(messages, options);
    }
    
    throw error;
  }
}

/**
 * Stream chat with messages
 */
export async function chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
  try {
    const finalModel = options?.model || getDefaultModel();
    const adapterToUse = getAdapterForModel(finalModel);
    return await adapterToUse.chatStream(messages, { ...options, model: finalModel });
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    const isGeminiQuotaError = errorMessage.includes('429') || 
                               errorMessage.includes('quota') || 
                               errorMessage.includes('rate limit') ||
                               errorMessage.includes('Too Many Requests');
    
    const currentClientType = getCurrentClientType();
    if (isGeminiQuotaError && currentClientType === 'gemini') {
      logger.warn('⚠️ Gemini quota exceeded, falling back to GPT for streaming');
      const gptClient = getAiClient('gpt');
      return await gptClient.chatStream(messages, options);
    }
    
    throw error;
  }
}

/**
 * Generate embeddings
 */
export async function embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
    const inputs = Array.isArray(input) ? input : [input];
    logger.info('🧠 AI Service embed called:', {
      inputCount: inputs.length,
      inputLengths: inputs.map(i => i.length),
      totalCharacters: inputs.reduce((sum, i) => sum + i.length, 0),
      options,
      note: 'Always using GPT for embeddings regardless of AI_TYPE'
    });
    
    try {
      // Always use GPT for embeddings, regardless of AI_TYPE
      // Use OPENAI_EMBEDDING_MODEL env var if not specified in options
      const { getEmbeddingModel } = await import('../utils/modelUtils');
      const embeddingModel = options?.model || getEmbeddingModel();
      const gptClient = getAiClient('gpt');
      const result = await gptClient.embed(input, { ...options, model: embeddingModel });
      const results = Array.isArray(result) ? result : [result];
      
      logger.info('✅ AI Service embed successful:', {
        resultCount: results.length,
        vectorDimensions: results[0]?.dimensions || results[0]?.vector?.length || 0,
        model: results[0]?.model,
        allVectorsValid: results.every(r => Array.isArray(r.vector) && r.vector.length > 0),
        clientUsed: 'gpt'
      });
      
      return result;
    } catch (error) {
      logger.error('❌ AI Service embed failed:', {
        error,
        inputCount: inputs.length,
        inputLengths: inputs.map(i => i.length)
      });
      throw error;
    }
  }

/**
 * Chat with RAG context
 */
export async function chatWithRag(
    userInput: string, 
    rag: RagContext, 
    options?: ChatRequestOptions,
    conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
    querySpec?: import('../types/queryTransformation').QuerySpec
  ): Promise<ChatResponse> {
    logger.info('🔧 Building RAG messages...');
    const messages = buildRagMessages(userInput, rag, conversationHistory, querySpec);
    logger.info('📋 RAG messages built:', {
      messageCount: messages.length,
      systemPrompt: messages[0]?.content?.substring(0, 200) + '...',
      lastMessageLength: messages[messages.length - 1]?.content?.length || 0,
      hasContext: rag.retrievedContexts && rag.retrievedContexts.length > 0,
      hasHistory: conversationHistory && conversationHistory.length > 0,
      historyLength: conversationHistory?.length || 0
    });
    
    logger.info('🚀 Calling LLM adapter...');
    const response = await chat(messages, options);
    logger.info('✅ LLM adapter response received');
    return response;
  }

/**
 * RAG with function calling support
 */
export async function chatWithRagAndFunctions(
    userInput: string, 
    rag: RagContext, 
    options?: ChatRequestOptions & { functions?: any[]; functionCall?: string },
    conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
    noRelevantDocsFunction?: any,
    querySpec?: import('../types/queryTransformation').QuerySpec
  ): Promise<ChatResponse & { functionCalled?: { name: string; arguments: any } }> {
    logger.info('🔧 Building RAG messages with function calling...');
    const messages = buildRagMessages(userInput, rag, conversationHistory, querySpec);
    
    // Add function definitions to the request
    const requestOptions: any = { ...options };
    if (options?.functions) {
      requestOptions.tools = options.functions.map((f: any) => ({
        type: 'function',
        function: f.function
      }));
    }

    // Call the adapter with function calling support
    const response = await chat(messages, requestOptions);
    
    // Check if a function was called
    const rawResponse = response.raw as any;
    const toolCalls = rawResponse?.choices?.[0]?.message?.tool_calls;
    
    if (toolCalls && toolCalls.length > 0) {
      const toolCall = toolCalls[0];
      if (toolCall.function?.name === 'no_relevant_documents') {
        logger.info('🔔 LLM called no_relevant_documents function');
        const functionArgs = JSON.parse(toolCall.function.arguments || '{}');
        return {
          ...response,
          text: '', // Empty text to trigger custom handling
          functionCalled: {
            name: 'no_relevant_documents',
            arguments: functionArgs
          }
        };
      }
    }
    
    return response;
  }

/**
 * Stream with RAG context
 */
export async function streamWithRag(
  userInput: string, 
  rag: RagContext, 
  options?: ChatRequestOptions,
  querySpec?: import('../types/queryTransformation').QuerySpec
): Promise<Readable> {
  const messages = buildRagMessages(userInput, rag, undefined, querySpec);
  return chatStream(messages, options);
}


/**
 * Translate text
 */
export async function translateText(text: string, options: {
    sourceLanguage?: string;
    targetLanguage: string;
    model?: string;
    preserveFormatting?: boolean;
  }): Promise<{
    translatedText: string;
    sourceLanguage?: string;
    targetLanguage: string;
    confidence?: number;
  }> {
    logger.info('🌐 Starting text translation:', {
      textLength: text.length,
      sourceLanguage: options.sourceLanguage,
      targetLanguage: options.targetLanguage,
      adapterType: getAdapter().constructor?.name || 'unknown'
    });

    try {
      const systemPrompt = `You are a professional translator. Translate the following text from ${options.sourceLanguage || 'auto-detect'} to ${options.targetLanguage}. 
      
      Requirements:
      - Maintain the original meaning and context
      - Preserve formatting and structure
      - Use natural, fluent language in the target language
      - If the text contains legal or technical terms, use appropriate terminology
      - ${options.preserveFormatting ? 'Preserve all formatting, line breaks, and structure' : 'Maintain readability while translating'}
      
      Only return the translated text, nothing else.`;

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text }
      ];

      // Calculate max tokens based on model limits
      const modelMaxTokens = options.model === 'gpt-3.5-turbo' ? 4096 : 8192;
      const calculatedTokens = Math.max(1024, text.length * 2);
      const maxTokens = Math.min(calculatedTokens, modelMaxTokens);
      
      logger.info('🔢 Token calculation:', {
        textLength: text.length,
        calculatedTokens,
        modelMaxTokens,
        finalMaxTokens: maxTokens,
        model: options.model
      });

      const response = await chat(messages, {
        model: options.model,
        temperature: 0.1, // Low temperature for consistent translation
        maxTokens: maxTokens
      });

      logger.info('✅ Text translation successful:', {
        originalLength: text.length,
        translatedLength: response.text.length,
        targetLanguage: options.targetLanguage
      });

      return {
        translatedText: response.text,
        sourceLanguage: options.sourceLanguage,
        targetLanguage: options.targetLanguage,
        confidence: 0.95 // High confidence for AI translation
      };
    } catch (error) {
      logger.error('❌ Text translation failed:', error);
      throw error;
    }
  }

/**
 * Detect language
 */
export async function detectLanguage(text: string): Promise<{
    language: string;
    confidence: number;
    alternatives?: Array<{ language: string; confidence: number }>;
  }> {
    logger.info('🔍 Starting language detection:', {
      textLength: text.length,
      adapterType: getAdapter().constructor?.name || 'unknown'
    });

    try {
      const systemPrompt = `You are a language detection expert. Analyze the following text and determine its language.

CRITICAL: You MUST return ONLY valid JSON, no markdown, no explanations, no additional text.

Return your response as a JSON object with these exact fields:
      - language: the detected language code (e.g., 'en', 'es', 'fr', 'ko', 'zh')
      - confidence: a number between 0 and 1 indicating your confidence
      - alternatives: an array of other possible languages with their confidence scores

Example response (return ONLY this JSON, nothing else):
      {
        "language": "en",
        "confidence": 0.95,
        "alternatives": [
          {"language": "en", "confidence": 0.95},
          {"language": "es", "confidence": 0.03},
          {"language": "fr", "confidence": 0.02}
        ]
      }`;

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text }
      ];

      const response = await chat(messages, {
        temperature: 0.1,
        maxTokens: 200
      });

      try {
        // Try to extract JSON from response (Claude might wrap it in markdown)
        let jsonText = response.text.trim();
        
        // Remove markdown code blocks if present
        if (jsonText.startsWith('```')) {
          const codeBlockMatch = jsonText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
          if (codeBlockMatch) {
            jsonText = codeBlockMatch[1].trim();
          }
        }
        
        // Try to find JSON object in the response
        const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const result = JSON.parse(jsonMatch[0]);
          
          // Validate result structure
          if (result.language && typeof result.language === 'string') {
        logger.info('✅ Language detection successful:', result);
            return {
              language: result.language,
              confidence: typeof result.confidence === 'number' ? result.confidence : 0.5,
              alternatives: Array.isArray(result.alternatives) ? result.alternatives : []
            };
          }
        }
        
        // If no valid JSON found, try to infer language from text
        logger.warn('Failed to parse language detection response, attempting text-based inference');
        
        // Simple heuristic: check if text contains Korean characters
        const hasKorean = /[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/.test(text);
        if (hasKorean) {
          return {
            language: 'ko',
            confidence: 0.7,
            alternatives: []
          };
        }
        
        // Default to English
        return {
          language: 'en',
          confidence: 0.5,
          alternatives: []
        };
      } catch (parseError) {
        // Fallback if JSON parsing fails
        logger.warn('Failed to parse language detection response, using fallback');
        
        // Simple heuristic: check if text contains Korean characters
        const hasKorean = /[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/.test(text);
        if (hasKorean) {
          return {
            language: 'ko',
            confidence: 0.6,
            alternatives: []
          };
        }
        
        return {
          language: 'en',
          confidence: 0.5,
          alternatives: []
        };
      }
    } catch (error) {
      logger.error('❌ Language detection failed:', error);
      throw error;
    }
  }

/**
 * Simple chat without RAG or OpenSearch (for web search mode)
 */
export async function simpleChat(
    userInput: string,
    options?: {
      tenantId?: string;
      model?: string;
      temperature?: number;
      maxTokens?: number;
      reasoning?: {
        effort?: string;
      };
      text?: {
        verbosity?: string;
      };
    }
  ): Promise<ChatResponse> {
    logger.info('🌐 Starting simple chat (web mode):', {
      userInput: userInput.substring(0, 100) + '...',
      options
    });

    const systemPrompt = SIMPLE_CHAT_SYSTEM_PROMPT;

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userInput }
    ];

    try {
      const model = options?.model;
      const temperature = model === 'gpt-5-nano' ? undefined : options?.temperature ?? 0.7;
      const maxTokens = options?.maxTokens ?? 2000;
      const supportsAdvancedControls = !!model && model.includes('gpt-5-nano');

      const chatOptions: ChatRequestOptions = {
        model,
        ...(temperature !== undefined ? { temperature } : {}),
        maxTokens,
      };

      if (supportsAdvancedControls && options?.reasoning) {
        chatOptions.reasoning = options.reasoning;
      }
      if (supportsAdvancedControls && options?.text) {
        chatOptions.text = options.text;
      }

      const response = await getAdapter().chat(messages, chatOptions);

      logger.info('✅ Simple chat successful:', {
        responseLength: response.text.length,
        model: response.model
      });

      return {
        text: response.text,
        model: response.model,
        usage: response.usage,
        sources: [], // No sources for simple chat
        documentMatches: [],
        llmContextChunkIds: []
      };
    } catch (error) {
      logger.error('❌ Simple chat failed:', error);
      throw error;
    }
  }

/**
 * RAG with automatic context retrieval from OpenSearch
 * 
 * @deprecated This function is deprecated. Use the new clean architecture:
 * - Layer 2: retrieveRAGContext() from retrievalService.ts
 * - Layer 3: generateResponse() from responseGenerationService.ts
 * 
 * This function is kept for backward compatibility but will be removed in a future version.
 */
export async function chatWithSearch(
    userInput: string, 
    searchOptions: {
      tenantId?: string;
      docId?: string;
      maxResults?: number;
      minScore?: number;
      searchType?: 'vector' | 'text' | 'hybrid';
      displayLimit?: number;
      llmLimit?: number;
      querySpec?: import('../types/queryTransformation').QuerySpec;
      conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>;
      attachedDocuments?: Array<{ docId: string; docName: string; s3Key: string; uploadedAt: string }>;
      multiLoopResults?: any; // Multi-loop RAG results if available
    } = {},
    chatOptions?: ChatRequestOptions,
    querySpec?: import('../types/queryTransformation').QuerySpec
  ): Promise<ChatResponse> {
    // Use QuerySpec if provided, otherwise use searchOptions.querySpec
    const effectiveQuerySpec = querySpec || searchOptions.querySpec;
    
    // Use refined query from QuerySpec if available
    const effectiveQuery = effectiveQuerySpec?.query_text || userInput;
    
    // Apply docId filter from QuerySpec if available
    const effectiveDocId = effectiveQuerySpec?.doc_refs && effectiveQuerySpec.doc_refs.length > 0
      ? effectiveQuerySpec.doc_refs[0]
      : searchOptions.docId;

    logger.info('🤖 Starting chatWithSearch:', {
      userInput: userInput.substring(0, 100) + '...',
      effectiveQuery: effectiveQuery.substring(0, 100) + '...',
      hasQuerySpec: !!effectiveQuerySpec,
      intent: effectiveQuerySpec?.intent,
      confidence: effectiveQuerySpec?.confidence,
      searchOptions: {
        ...searchOptions,
        docId: effectiveDocId,
      },
      timestamp: new Date().toISOString()
    });

    // Import search functions dynamically to avoid circular dependencies
    const { searchChunksByVector, searchChunksByText, searchChunksHybrid } = await import('./searchService');
    
    let retrievedContexts: Array<{ id: string; text: string; score?: number; metadata?: Record<string, any> }> = [];
    let searchResults: any[] = [];
    let searchResultsForSources: any[] = [];
    let llmContextChunkIds: string[] = [];
    let documentMatches: DocumentMatch[] = [];

    const resolvedLlmLimit = typeof searchOptions.llmLimit === 'number' && Number.isFinite(searchOptions.llmLimit) && searchOptions.llmLimit > 0
      ? Math.floor(searchOptions.llmLimit)
      : 20;
    const resolvedDisplayLimitCandidate = typeof searchOptions.displayLimit === 'number' && Number.isFinite(searchOptions.displayLimit) && searchOptions.displayLimit > 0
      ? Math.floor(searchOptions.displayLimit)
      : (typeof searchOptions.maxResults === 'number' && Number.isFinite(searchOptions.maxResults) && searchOptions.maxResults > 0
        ? Math.floor(searchOptions.maxResults)
        : 20);
    const llmLimit = Math.max(1, resolvedLlmLimit);
    const displayLimit = Math.max(llmLimit, resolvedDisplayLimitCandidate);
    const searchLimit = Math.max(displayLimit, llmLimit);

    try {
      logger.info('🧠 Generating embedding for refined query...');
      // Generate embedding for the refined query (from QuerySpec if available)
      const embeddingMaxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
      const embeddingInitialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '500', 10);
      
      const embedding = await callWithRetry(
        () => embed(effectiveQuery),
        'embedding generation',
        {
          maxRetries: embeddingMaxRetries,
          initialDelay: embeddingInitialDelay,
          maxDelay: 5000,
          backoffFactor: 2
        }
      );
      const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
      logger.info('✅ Embedding generated:', {
        vectorLength: queryVector.length,
        model: Array.isArray(embedding) ? embedding[0].model : embedding.model,
        usedRefinedQuery: effectiveQuery !== userInput,
      });

      // OpenSearch indices should exist - if they don't, it's a configuration error
      logger.info('🔍 Proceeding with OpenSearch search (indices should already exist)');

      logger.info('🔍 Searching OpenSearch with type:', searchOptions.searchType || 'hybrid');
      logger.info('🔍 Search parameters:', {
        originalInput: userInput.substring(0, 100) + '...',
        effectiveQuery: effectiveQuery.substring(0, 100) + '...',
        queryVectorLength: queryVector.length,
        searchOptions: {
          size: searchLimit,
          displayLimit,
          llmLimit,
          tenantId: searchOptions.tenantId,
          docId: effectiveDocId, // Use effective docId from QuerySpec
          minScore: searchOptions.minScore
        },
        querySpec: effectiveQuerySpec ? {
          intent: effectiveQuerySpec.intent,
          confidence: effectiveQuerySpec.confidence,
          hasParties: (effectiveQuerySpec.parties?.length || 0) > 0,
          hasJurisdictions: (effectiveQuerySpec.jurisdictions?.length || 0) > 0,
          hasTopics: (effectiveQuerySpec.topics?.length || 0) > 0,
        } : null,
      });
      
      // Search based on type (with retry logic)
      const searchMaxRetries = parseInt(process.env.OPENSEARCH_MAX_RETRIES || '2', 10);
      const searchInitialDelay = parseInt(process.env.OPENSEARCH_RETRY_INITIAL_DELAY || '2000', 10);
      
      try {
        switch (searchOptions.searchType || 'hybrid') {
          case 'vector':
            logger.info('🔍 Executing vector search...');
            searchResults = await callWithRetry(
              () => searchChunksByVector(queryVector, {
                size: searchLimit,
                tenantId: searchOptions.tenantId,
                docId: effectiveDocId,
                minScore: searchOptions.minScore,
                querySpec: effectiveQuerySpec,
              }),
              'vector search',
              {
                maxRetries: searchMaxRetries,
                initialDelay: searchInitialDelay,
                maxDelay: 10000,
                backoffFactor: 2
              }
            );
            logger.info('✅ Vector search completed, results:', searchResults.length);
            break;
          case 'text':
            logger.info('🔍 Executing text search...');
            searchResults = await callWithRetry(
              () => searchChunksByText(effectiveQuery, {
                size: searchLimit,
                tenantId: searchOptions.tenantId,
                docId: effectiveDocId,
                minScore: searchOptions.minScore,
                querySpec: effectiveQuerySpec,
              }),
              'text search',
              {
                maxRetries: searchMaxRetries,
                initialDelay: searchInitialDelay,
                maxDelay: 10000,
                backoffFactor: 2
              }
            );
            logger.info('✅ Text search completed, results:', searchResults.length);
            break;
          case 'hybrid':
          default:
            logger.info('🔍 Executing hybrid search...');
            searchResults = await callWithRetry(
              () => searchChunksHybrid(queryVector, effectiveQuery, {
                size: searchLimit,
                tenantId: searchOptions.tenantId,
                docId: effectiveDocId,
                minScore: searchOptions.minScore,
                querySpec: effectiveQuerySpec,
              }),
              'hybrid search',
              {
                maxRetries: searchMaxRetries,
                initialDelay: searchInitialDelay,
                maxDelay: 10000,
                backoffFactor: 2
              }
            );
            logger.info('✅ Hybrid search completed, results:', searchResults.length);
            break;
        }
      } catch (searchError) {
        logger.error('❌ Search execution failed:', searchError);
        throw searchError;
      }

      logger.info('📊 OpenSearch search results:', {
        resultCount: searchResults.length,
        results: searchResults.map(r => ({
          chunk_id: r.chunk_id,
          doc_id: r.doc_id,
          s3_url: r.s3_url,
          s3_key: r.s3_key,
          original_file_name: r.original_file_name,
          score: r.score,
          textLength: r.text.length,
          textPreview: r.text.substring(0, 100) + '...'
        }))
      });

      const llmResults = searchResults.slice(0, llmLimit);
      
      // For sources: use all qualifying results (not limited by displayLimit)
      // This ensures all documents that pass minScore are shown in frontend
      const useDynamicLimit = (searchOptions as any).useDynamicLimit !== false; // Default to true
      let displayResults: any[];
      
      if (useDynamicLimit) {
        // Include all search results that pass minScore threshold
        const qualifiedResults = searchOptions.minScore 
          ? searchResults.filter(r => (r.score || 0) >= searchOptions.minScore!)
          : searchResults;
        
        // Apply max limit as safety cap
        const maxLimit = (searchOptions as any).maxDynamicLimit || displayLimit || 50;
        displayResults = qualifiedResults.slice(0, maxLimit);
        
        logger.info('🎯 Dynamic limit for sources:', {
          totalRetrieved: searchResults.length,
          qualifiedByMinScore: qualifiedResults.length,
          finalSourcesCount: displayResults.length,
          minScore: searchOptions.minScore,
          maxLimit
        });
      } else {
        // Fallback to fixed displayLimit
        displayResults = searchResults.slice(0, displayLimit);
      }
      
      // Persist results for downstream usage (LLM + UI)
      // IMPORTANT: Only include chunks actually sent to LLM in sources
      llmContextChunkIds = llmResults.map(result => result.chunk_id);
      const llmChunkIdsSet = new Set(llmContextChunkIds);
      
      // Filter displayResults to only include chunks sent to LLM
      searchResultsForSources = displayResults.filter(result => 
        result.chunk_id && llmChunkIdsSet.has(result.chunk_id)
      );
      
      // Log retrieval stats: OpenSearch results vs LLM input
      console.log(`📊 RAG Stats: OpenSearch=${searchResults.length} chunks → LLM=${llmResults.length} chunks → Sources=${searchResultsForSources.length} chunks (only LLM-used)`);

      logger.info('🔢 Result limits applied:', {
        requestedSearchLimit: searchLimit,
        llmLimit,
        displayLimit,
        totalRetrieved: searchResults.length,
        llmResultCount: llmResults.length,
        displayResultCount: displayResults.length,
        llmChunkSample: llmContextChunkIds.slice(0, 5)
      });

      // Use helper function to aggregate document matches
      documentMatches = aggregateDocumentMatches(displayResults);

      // Debug: Check if search results are empty
      if (searchResults.length === 0) {
        logger.info('⚠️ No search results found! This explains empty sources.');
        logger.info('🔍 Search options used:', searchOptions);
        logger.info('🔍 This could be due to:');
        logger.info('  - No documents in OpenSearch');
        logger.info('  - Search query not matching any documents');
        logger.info('  - MinScore too high (current:', searchOptions.minScore || 'none', ')');
        logger.info('  - TenantId filter (current:', searchOptions.tenantId || 'none', ')');
      } else {
        logger.info('✅ Search returned results, checking S3 fields...');
      }

      // Debug: Check if S3 fields are present
      logger.info('🔍 S3 fields debug:', {
        hasS3Url: searchResults.some(r => r.s3_url),
        hasS3Key: searchResults.some(r => r.s3_key),
        s3FieldsCount: searchResults.filter(r => r.s3_url && r.s3_key).length,
        sampleResult: searchResults[0] ? {
          chunk_id: searchResults[0].chunk_id,
          s3_url: searchResults[0].s3_url,
          s3_key: searchResults[0].s3_key,
          original_file_name: searchResults[0].original_file_name
        } : null
      });

      // Debug: Check what fields are actually present in search results
      if (searchResults.length > 0) {
        logger.info('🔍 Full sample search result:', {
          chunk_id: searchResults[0].chunk_id,
          doc_id: searchResults[0].doc_id,
          s3_url: searchResults[0].s3_url,
          s3_key: searchResults[0].s3_key,
          original_file_name: searchResults[0].original_file_name,
          allFields: Object.keys(searchResults[0])
        });
      }

      // Prepare RAG context: extract relevant snippets from large chunks
      const { prepareRagContext } = await import('./ragContextPreparationService');
      const preparedContext = await prepareRagContext(
        llmResults,
        userInput,
        effectiveQuerySpec
      );

      // Transform prepared text snippets to RAG context format - merge with original chunk metadata
      retrievedContexts = preparedContext.textSnippets.map((snippet, index) => {
        const originalChunk = llmResults[snippet.originalChunkIndex];
        return {
          id: originalChunk?.chunk_id || `chunk-${index}`,
          text: snippet.text,
          score: originalChunk?.score || 0,
          // Enhanced metadata for better context
          s3_url: snippet.s3Url || originalChunk?.s3_url,
          s3_key: originalChunk?.metadata?.s3_key,
          original_file_name: originalChunk?.original_file_name,
          page_number: originalChunk?.page_number,
          section_title: originalChunk?.section_title,
          doc_id: originalChunk?.doc_id,
          metadata: {
            doc_id: originalChunk?.doc_id,
            ...originalChunk?.metadata
          }
        };
      });

      logger.info('📝 Retrieved contexts for RAG:', {
        contextCount: retrievedContexts.length,
        totalTextLength: retrievedContexts.reduce((sum, ctx) => sum + ctx.text.length, 0)
      });

    } catch (error) {
      logger.error('❌ Search failed, proceeding without context:', error);
      logger.info('🔍 Search error details:', {
        errorMessage: (error as any)?.message,
        errorStack: (error as any)?.stack,
        searchOptions
      });
    }

    // If no contexts were retrieved and we have docId filter, try to get all chunks from those documents
    if (retrievedContexts.length === 0 && effectiveDocId) {
      logger.info('⚠️ No contexts retrieved from search, attempting to get all chunks from attached documents...');
      
      try {
        const { getDocumentChunks } = await import('./searchService');
        
        // Get doc IDs to search - use all doc_refs if available
        const docIdsToSearch: string[] = [];
        const docIdToS3KeyMap = new Map<string, string>(); // Map docId to s3Key
        
        if (effectiveQuerySpec?.doc_refs && effectiveQuerySpec.doc_refs.length > 0) {
          docIdsToSearch.push(...effectiveQuerySpec.doc_refs);
        } else if (effectiveDocId) {
          docIdsToSearch.push(effectiveDocId);
        }
        
        // Build map of docId to s3Key from attached documents
        if (searchOptions.attachedDocuments && searchOptions.attachedDocuments.length > 0) {
          for (const doc of searchOptions.attachedDocuments) {
            docIdToS3KeyMap.set(doc.docId, doc.s3Key);
          }
        }
        
        // Get all chunks from each document
        const allChunks: any[] = [];
        for (const docId of docIdsToSearch) {
          try {
            const s3Key = docIdToS3KeyMap.get(docId);
            const docChunks = await getDocumentChunks(docId, {
              size: searchLimit,
              tenantId: searchOptions.tenantId,
              s3Key: s3Key // Pass s3Key to try alternative lookup
            });
            allChunks.push(...docChunks);
            logger.info(`✅ Retrieved ${docChunks.length} chunks from document ${docId}${s3Key ? ` (also tried s3Key: ${s3Key})` : ''}`);
          } catch (error: any) {
            logger.warn(`⚠️ Failed to get chunks for document ${docId}:`, error.message);
          }
        }
        
        if (allChunks.length > 0) {
          // Sort by page number
          allChunks.sort((a, b) => (a.page_start || 0) - (b.page_start || 0));
          
          // Use these chunks as search results
          searchResults = allChunks.slice(0, searchLimit);
          llmContextChunkIds = allChunks.slice(0, llmLimit).map((r: any) => r.chunk_id);
          const llmChunkIdsSet = new Set(llmContextChunkIds);
          
          // IMPORTANT: Only include chunks actually sent to LLM in sources
          searchResultsForSources = allChunks
            .slice(0, displayLimit)
            .filter((r: any) => r.chunk_id && llmChunkIdsSet.has(r.chunk_id));
          
          // Prepare RAG context: extract relevant snippets from large chunks
          const { prepareRagContext } = await import('./ragContextPreparationService');
          const fallbackChunks = allChunks.slice(0, llmLimit);
          const preparedContext = await prepareRagContext(
            fallbackChunks,
            userInput,
            effectiveQuerySpec
          );

          // Transform prepared text snippets to retrieved contexts - merge with original chunk metadata
          retrievedContexts = preparedContext.textSnippets.map((snippet, index) => {
            const originalChunk = fallbackChunks[snippet.originalChunkIndex];
            return {
              id: originalChunk?.chunk_id || `chunk-${index}`,
              text: snippet.text,
              score: originalChunk?.score || 1.0,
              s3_url: snippet.s3Url || originalChunk?.s3_url,
              s3_key: originalChunk?.metadata?.s3_key,
              original_file_name: originalChunk?.original_file_name,
              page_number: originalChunk?.page_number,
              section_title: originalChunk?.section_title,
              doc_id: originalChunk?.doc_id,
              metadata: {
                doc_id: originalChunk?.doc_id,
                ...originalChunk?.metadata
              }
            };
          });
          
          logger.info(`✅ Retrieved ${retrievedContexts.length} chunks from ${docIdsToSearch.length} document(s) as fallback`);
        }
      } catch (fallbackError: any) {
        logger.warn('⚠️ Fallback to get all chunks failed:', fallbackError.message);
      }
    }
    
    // If still no contexts, return early (only for non-document modes - document mode should have gotten chunks above)
    if (retrievedContexts.length === 0) {
      logger.info('⚠️ No contexts retrieved from search, returning empty response for custom handling');
      return {
        text: '', // Empty text - will be customized in route handler
        model: 'none',
        sources: [],
        documentMatches: [],
        llmContextChunkIds: [],
        raw: undefined
      };
    }

    // Build RAG context
    const ragContext: RagContext = {
      systemPrompt: `You are a helpful legal assistant and personal document assistant. 

CRITICAL INSTRUCTION: You MUST ALWAYS answer questions based on the provided document context from OpenSearch. Provide detailed, comprehensive answers by thoroughly reading and analyzing the context.

When you have document context available:
- ALWAYS base your answer exclusively on the provided context from OpenSearch
- Read the context carefully and thoroughly to provide detailed, comprehensive answers
- Use the provided context to answer questions accurately with full detail and depth
- Always cite the source document and page numbers when available
- The provided S3 URLs are presigned download links for accessing full documents
- Provide thorough explanations and detailed analysis based on the context
- Extract and present all relevant information from the context in a comprehensive manner
- Be helpful and positive in your responses
- If the context is related to the question (even if not perfectly matching), you MUST answer based on it - do NOT call the function

CRITICAL: Only call the "no_relevant_documents" function if the provided context is COMPLETELY UNRELATED to the user's question (e.g., context is about contracts but question is about case law, or context mentions different parties/topics entirely). If the context is even remotely related to the question topic, you MUST answer based on it.

IMPORTANT: Never use negative phrases in your responses. Do NOT say:
- "no context found"
- "not found"
- "unable to find"
- "cannot find"
- "no documents found"
- "no relevant information"
- "I don't have access to"
- "I cannot locate"

Instead, provide helpful, constructive responses. If context is limited, answer based on what you know or provide general guidance without mentioning the absence of context.`,
      retrievedContexts
    };

    logger.info('🎯 Calling LLM with RAG context...');
    
    // Only provide the function if we have contexts but they might be irrelevant
    // If we have high-scoring contexts, don't provide the function at all
    const hasHighScoreContexts = retrievedContexts.some(ctx => (ctx.score || 0) > 0.7);
    const shouldProvideFunction = !hasHighScoreContexts && retrievedContexts.length > 0;
    
    // Define function for LLM to call when no relevant documents are found
    const noRelevantDocsFunction = {
      type: 'function' as const,
      function: {
        name: 'no_relevant_documents',
        description: 'ONLY call this function if the provided document context is COMPLETELY UNRELATED to the user\'s question (e.g., context is about contracts but question is about case law, or context mentions completely different parties/topics). If the context is even remotely related to the question topic, you MUST answer based on it instead of calling this function. This function triggers a search for similar files.',
        parameters: {
          type: 'object',
          properties: {
            reason: {
              type: 'string',
              description: 'Brief reason why the documents are not relevant (e.g., "No documents mention CAPTK", "Documents are about different topic")'
            },
            query: {
              type: 'string',
              description: 'The user\'s original query for searching similar files'
            }
          },
          required: ['reason', 'query']
        }
      }
    };

    // Add function calling support to the chat request (only if we should provide it)
    const functionCallingOptions = {
      ...chatOptions,
      functions: shouldProvideFunction ? [noRelevantDocsFunction] : [], // Only provide function if contexts might be irrelevant
      functionCall: shouldProvideFunction ? ('auto' as const) : undefined // Disable function calling if we have high-score contexts
    };

    // Generate response with RAG, including conversation history and function calling
    const conversationHistory = searchOptions.conversationHistory;
    // Set temperature from retrieval characteristics if available
    const characteristics = searchOptions.querySpec?.retrievalCharacteristics;
    const temperature = characteristics?.temperature !== undefined 
      ? characteristics.temperature 
      : (characteristics?.requiresExhaustiveRetrieval || characteristics?.needsStructuredOutput ? 0 : chatOptions?.temperature);
    
    const finalChatOptions = { ...chatOptions, temperature };
    
    const response = shouldProvideFunction 
      ? await chatWithRagAndFunctions(userInput, ragContext, functionCallingOptions, conversationHistory, noRelevantDocsFunction, searchOptions.querySpec)
      : await chatWithRag(userInput, ragContext, finalChatOptions, conversationHistory, searchOptions.querySpec); // Use regular RAG without function calling
    
    logger.info('✅ LLM response generated:', {
      responseLength: response.text.length,
      model: response.model,
      usage: response.usage,
      responsePreview: response.text.substring(0, 200) + '...'
    });

    // Debug: Check searchResults before sources construction
    logger.info('🔍 Debug before sources construction:', {
      searchResultsLength: searchResults.length,
      searchResultsType: typeof searchResults,
      searchResultsIsArray: Array.isArray(searchResults),
      sampleSearchResult: searchResults[0] ? {
        chunk_id: searchResults[0].chunk_id,
        s3_url: searchResults[0].s3_url,
        s3_key: searchResults[0].s3_key,
        original_file_name: searchResults[0].original_file_name
      } : null
    });

    // Use the stored search results for sources construction
    const sourcesToUse = searchResultsForSources || searchResults || [];
    logger.info('🔍 Using search results for sources:', {
      sourcesToUseLength: sourcesToUse.length,
      sampleSourceToUse: sourcesToUse[0] ? {
        chunk_id: sourcesToUse[0].chunk_id,
        s3_url: sourcesToUse[0].s3_url,
        s3_key: sourcesToUse[0].s3_key,
        original_file_name: sourcesToUse[0].original_file_name
      } : null
    });

    // Use helper function to build sources
    const sources = await buildSources(sourcesToUse);

    const responseWithSources: ChatResponse = {
      ...response,
      sources,
      documentMatches,
      llmContextChunkIds,
      // Include multi-loop results if provided
      multiLoopResults: searchOptions.multiLoopResults
    };

    logger.info('🔍 Final response with sources:', {
      hasSources: !!responseWithSources.sources,
      sourcesLength: responseWithSources.sources?.length || 0,
      documentMatchesCount: responseWithSources.documentMatches?.length || 0,
      llmContextChunkIds: responseWithSources.llmContextChunkIds,
      responseKeys: Object.keys(responseWithSources)
    });

    return responseWithSources;
  }

/**
 * Chat with memory context (no RAG search)
 * Used when query can be answered from conversation memory
 */
export async function chatWithMemory(
    userInput: string,
    memoryContext: string,
    conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
    options?: {
      tenantId?: string;
      querySpec?: any;
      filterInstructions?: string;
      memoryDocuments?: Array<{
        docId: string;
        docName: string;
        summary: string;
        keyFacts: string[];
        retrievedAt: Date;
        queryContext: string;
        metadata?: Record<string, any>;
      }>;
      ragContext?: {
        chunks: any[];
        documents: any[];
      };
    }
  ): Promise<ChatResponse> {
    logger.info('🧠 Chatting with memory context:', {
      userInput: userInput.substring(0, 100) + '...',
      memoryContextLength: memoryContext.length,
      hasHistory: !!conversationHistory && conversationHistory.length > 0,
      memoryDocsCount: options?.memoryDocuments?.length || 0
    });

    // Build system prompt with memory context
    const systemPrompt = `You are a helpful legal assistant. Answer the user's question based on the conversation memory provided.

## Conversation Memory:
${memoryContext}

${options?.filterInstructions ? `\n## Filter Instructions:
${options.filterInstructions}\n` : ''}

## Instructions:
- Answer based ONLY on the memory context provided
- **CRITICAL: Provide detailed, descriptive responses with context**
  - **For factual queries (dates, names, events, transactions): ALWAYS include context and background**
  - **For "when" questions: Include the date/time AND what happened, who was involved, and where it's documented**
  - **For "what" questions: Include the answer AND supporting details, context, and source information**
  - **For "who" questions: Include the person/entity AND their role, context, and relevant details**
  - **Minimum response quality: Every factual answer should be at least 2-3 sentences with supporting context**
  - **Never provide one-word or one-sentence answers - always expand with relevant context from memory**
  - **Example of good response: "The event occurred on 7/8/2020. This date is documented in [Document Name] on page [X], which shows [additional context about the event, who was involved, what happened]."**
  - **Example of poor response: "7/8/2020" (too brief, lacks context)**
- **CRITICAL: When asked "where did you get this", "show me the document", "which documents", "list documents", "can you show me that document", or similar questions about sources:**
  - **FIRST: Check the "Available Documents in Memory" section at the top - these are ALL documents available in this conversation**
  - **SECOND: Look in the "Recent Query History" section for "📄 Documents used in this response:" lines**
  - **These show the exact document names that were used in previous responses**
  - **ALWAYS list these document names when asked about sources**
  - **If query history shows documents used, list those. Otherwise, list documents from "Available Documents in Memory"**
- **When asked to list documents, provide the document names from the query history or memory context**
- **When asked "which documents did you use" or "list the documents", extract document names from the query history's documentsUsed or sources fields**
- **If the query asks "what documents" or "show documents", look for document names in the Recent Query History section**
- If the query asks to filter/analyze documents from memory, do so
- Be specific and cite which documents you're referencing
- If the memory doesn't contain enough information, politely say so
- Never make up information not in the memory context`;

    // Build messages
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt }
    ];

    // Add conversation history
    if (conversationHistory && conversationHistory.length > 0) {
      const recentHistory = conversationHistory.slice(-20);
      for (const msg of recentHistory) {
        messages.push({
          role: msg.type === 'user' ? 'user' : 'assistant',
          content: msg.content
        });
      }
    }

    // Add current user message
    messages.push({ role: 'user', content: userInput });

    // Call LLM
    const response = await chat(messages, {
      model: getDefaultModel(),
      temperature: 0.7
    });

    // Build sources and documentMatches from RAG context or memory documents
    let sources: any[] = [];
    let documentMatches: any[] = [];

    // Prefer RAG context if available (from OpenSearch search)
    if (options?.ragContext && options.ragContext.chunks.length > 0) {
      try {
        const { getS3DownloadUrl } = await import('./s3Service');
        const ragChunks = options.ragContext.chunks;
        const ragDocs = options.ragContext.documents;

        // Build sources from RAG chunks
        const { generateSourceS3Url, sanitizeSourceText } = await import('../utils/sourceUtils');
        sources = await Promise.all(ragChunks.map(async (chunk: any) => {
          const { s3Url, s3Key, originalFileName } = await generateSourceS3Url(
            chunk.doc_id || '',
            chunk.s3_key || chunk.doc_id,
            chunk.original_file_name,
            chunk.chunk_id,
            chunk.s3_url // Pass existing s3_url to preserve it
          );

          const sanitizedText = sanitizeSourceText(chunk.text);

          return {
            chunk_id: chunk.chunk_id,
            doc_id: chunk.doc_id,
            original_file_name: originalFileName,
            s3_url: s3Url || chunk.s3_url,
            s3_key: s3Key,
            text: sanitizedText,
            score: chunk.score || 1.0,
            page_number: chunk.page_number,
            section_title: chunk.section_title,
            clause_number: chunk.clause_number,
            source_context: chunk.source_context
          };
        }));

        // Build documentMatches from RAG chunks grouped by document
        const docMap = new Map<string, any[]>();
        ragChunks.forEach((chunk: any) => {
          if (!docMap.has(chunk.doc_id)) {
            docMap.set(chunk.doc_id, []);
          }
          docMap.get(chunk.doc_id)!.push(chunk);
        });

        documentMatches = await Promise.all(Array.from(docMap.entries()).map(async ([docId, docChunks]) => {
          const memDoc = ragDocs.find(d => d.docId === docId);
          const bestScore = Math.max(...docChunks.map((c: any) => c.score || 0));
          const pageNumbers = [...new Set(docChunks.map((c: any) => c.page_number).filter((p: any) => p !== undefined))] as number[];
          
          const { generateSourceS3Url } = await import('../utils/sourceUtils');
          const { s3Url: generatedS3Url, s3Key: finalS3Key } = await generateSourceS3Url(
            docId,
            docChunks[0]?.s3_key || docId,
            memDoc?.docName || docChunks[0]?.original_file_name
          );
          const s3Url = generatedS3Url || docChunks[0]?.s3_url;
          const s3Key = finalS3Key;

          return {
            doc_id: docId,
            original_file_name: memDoc?.docName || docChunks[0]?.original_file_name,
            s3_url: s3Url,
            s3_key: s3Key,
            bestScore: bestScore,
            totalMatches: docChunks.length,
            pageNumbers: pageNumbers.sort((a, b) => a - b),
            topSnippets: docChunks.slice(0, 5).map((chunk: any) => ({
              chunk_id: chunk.chunk_id,
              text: chunk.text?.substring(0, 300) || '',
              score: chunk.score,
              page_number: chunk.page_number,
              section_title: chunk.section_title,
              clause_number: chunk.clause_number
            }))
          };
        }));

        logger.info('📚 Built sources from RAG context:', {
          sourcesCount: sources.length,
          documentMatchesCount: documentMatches.length
        });
      } catch (error) {
        logger.error('❌ Failed to build sources from RAG context:', error);
      }
    } else if (options?.memoryDocuments && options.memoryDocuments.length > 0) {
      // Fallback: Build from memory documents if no RAG context
      try {
        const { getDocumentChunks } = await import('./searchService');
        const { getS3DownloadUrl } = await import('./s3Service');

        // Get chunks for each memory document
        const allChunks: any[] = [];
        for (const memDoc of options.memoryDocuments) {
          try {
            const chunks = await getDocumentChunks(memDoc.docId, {
              size: 10, // Get a few representative chunks
              tenantId: options.tenantId,
              includeMetadata: true
            });
            
            if (chunks.length > 0) {
              allChunks.push(...chunks);
              
              // Build document match entry
              const docChunks = chunks;
              const bestScore = Math.max(...docChunks.map(c => c.score || 0));
              const pageNumbers = [...new Set(docChunks.map(c => c.page_number).filter(p => p !== undefined))] as number[];
              
              // Get S3 URL
              const { generateSourceS3Url } = await import('../utils/sourceUtils');
              const { s3Url: generatedS3Url, s3Key: finalS3Key } = await generateSourceS3Url(
                memDoc.docId,
                docChunks[0]?.s3_key || memDoc.docId,
                memDoc.docName
              );
              const s3Url = generatedS3Url || docChunks[0]?.s3_url;
              const s3Key = finalS3Key;

              documentMatches.push({
                doc_id: memDoc.docId,
                original_file_name: memDoc.docName,
                s3_url: s3Url,
                s3_key: s3Key,
                bestScore: bestScore,
                totalMatches: docChunks.length,
                pageNumbers: pageNumbers.sort((a, b) => a - b),
                topSnippets: docChunks.slice(0, 3).map(chunk => ({
                  chunk_id: chunk.chunk_id,
                  text: chunk.text?.substring(0, 200) || '',
                  score: chunk.score,
                  page_number: chunk.page_number,
                  section_title: chunk.section_title,
                  clause_number: chunk.clause_number
                }))
              });
            }
          } catch (error) {
            logger.warn(`⚠️ Failed to get chunks for memory doc ${memDoc.docId}:`, error);
          }
        }

        // Build sources from chunks
        const { generateSourceS3Url, sanitizeSourceText } = await import('../utils/sourceUtils');
        sources = await Promise.all(allChunks.slice(0, 20).map(async (chunk) => {
          const { s3Url, s3Key, originalFileName } = await generateSourceS3Url(
            chunk.doc_id || '',
            chunk.s3_key || chunk.doc_id,
            chunk.original_file_name,
            chunk.chunk_id,
            chunk.s3_url // Pass existing s3_url to preserve it
          );

          const sanitizedText = sanitizeSourceText(chunk.text);

          return {
            chunk_id: chunk.chunk_id,
            doc_id: chunk.doc_id,
            original_file_name: originalFileName,
            s3_url: s3Url || chunk.s3_url,
            s3_key: s3Key,
            text: sanitizedText,
            score: chunk.score || 1.0,
            page_number: chunk.page_number,
            section_title: chunk.section_title,
            clause_number: chunk.clause_number,
            source_context: chunk.source_context
          };
        }));

        logger.info('📚 Built sources from memory documents:', {
          sourcesCount: sources.length,
          documentMatchesCount: documentMatches.length
        });
      } catch (error) {
        logger.error('❌ Failed to build sources from memory documents:', error);
      }
    }

    return {
      text: response.text,
      model: response.model,
      usage: response.usage,
      sources: sources,
      documentMatches: documentMatches,
      llmContextChunkIds: sources.map(s => s.chunk_id),
      raw: response.raw
    };
  }

/**
 * Stream with search
 */
export async function streamWithSearch(
    userInput: string, 
    searchOptions: {
      tenantId?: string;
      docId?: string;
      maxResults?: number;
      minScore?: number;
      searchType?: 'vector' | 'text' | 'hybrid';
    } = {},
    chatOptions?: ChatRequestOptions
  ): Promise<Readable> {
    // Import search functions dynamically to avoid circular dependencies
    const { searchChunksByVector, searchChunksByText, searchChunksHybrid } = await import('./searchService');
    
    let retrievedContexts: Array<{ id: string; text: string; score?: number; metadata?: Record<string, any> }> = [];

    try {
      // Generate embedding for the user input
      const embedding = await embed(userInput);
      const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;

      // Search based on type
      let searchResults;
      switch (searchOptions.searchType || 'hybrid') {
        case 'vector':
          searchResults = await searchChunksByVector(queryVector, {
            size: searchOptions.maxResults || 5,
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: searchOptions.minScore
          });
          break;
        case 'text':
          searchResults = await searchChunksByText(userInput, {
            size: searchOptions.maxResults || 5,
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: searchOptions.minScore
          });
          break;
        case 'hybrid':
        default:
          searchResults = await searchChunksHybrid(queryVector, userInput, {
            size: searchOptions.maxResults || 5,
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: searchOptions.minScore
          });
          break;
      }

      // Transform search results to RAG context format with enhanced source information
      retrievedContexts = searchResults.map(result => ({
        id: result.chunk_id,
        text: result.text,
        score: result.score,
        // Enhanced metadata for better context
        s3_url: result.s3_url,
        s3_key: result.s3_key,
        original_file_name: result.original_file_name,
        page_number: result.page_number,
        section_title: result.section_title,
        doc_id: result.doc_id,
        metadata: {
          doc_id: result.doc_id,
          page_start: result.page_start,
          page_end: result.page_end,
          page_number: result.page_number,
          section_title: result.section_title,
          clause_number: result.clause_number,
          source_context: result.source_context,
          start_index: result.start_index,
          end_index: result.end_index,
          created_at: result.created_at
        }
      }));

    } catch (error) {
      logger.warn('Search failed, proceeding without context:', error);
    }

    // Build RAG context
    const ragContext: RagContext = {
      systemPrompt: `You are a helpful legal assistant and personal document assistant. 

CRITICAL INSTRUCTION: You MUST ALWAYS answer questions based on the provided document context from OpenSearch. Provide detailed, comprehensive answers by thoroughly reading and analyzing the context.

When you have document context available:
- ALWAYS base your answer exclusively on the provided context from OpenSearch
- Read the context carefully and thoroughly to provide detailed, comprehensive answers
- Use the provided context to answer questions accurately with full detail and depth
- Always cite the source document and page numbers when available
- The provided S3 URLs are presigned download links for accessing full documents
- Provide thorough explanations and detailed analysis based on the context
- Extract and present all relevant information from the context in a comprehensive manner
- Be helpful and positive in your responses`,
      retrievedContexts
    };

    // Generate streaming response with RAG
    return streamWithRag(userInput, ragContext, chatOptions);
  }

/**
 * Analyze an image using GPT-4o vision
 */
export async function analyzeImage(options: ImageAnalysisOptions): Promise<string> {
    const {
      image,
      mimeType,
      prompt,
      model = 'gpt-4o',
      temperature = 0.1,
      maxTokens = 4000
    } = options;

    try {
      logger.info('🤖 Analyzing image with GPT-4o...');
      
      // Use OpenAI API for image analysis
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: model,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: prompt
                },
                {
                  type: 'image_url',
                  image_url: {
                    url: `data:${mimeType};base64,${image}`
                  }
                }
              ]
            }
          ],
          temperature: temperature,
          max_tokens: maxTokens
        })
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(`OpenAI API error: ${errorData.error?.message || 'Unknown error'}`);
      }

      const data = await response.json();
      const analysis = data.choices[0]?.message?.content;

      if (!analysis) {
        throw new Error('No analysis returned from GPT-4o');
      }

      logger.info(`✅ Image analysis completed: ${analysis.length} characters`);
      return analysis;

    } catch (error: any) {
      logger.error('❌ Image analysis failed:', error);
      throw new Error(`Image analysis failed: ${error.message}`);
    }
  }

/**
 * Enhanced RAG with task planning, contextual retrieval, and context window management
 * 
 * @deprecated This function is deprecated. Use the new clean architecture:
 * - Layer 2: retrieveRAGContext() from retrievalService.ts
 * - Layer 3: generateResponse() from responseGenerationService.ts
 * 
 * This function will be removed in a future version.
 */
export async function chatWithEnhancedRAG(
    userInput: string,
    searchOptions: {
      tenantId?: string;
      docId?: string;
      maxResults?: number;
      minScore?: number;
      searchType?: 'vector' | 'text' | 'hybrid';
      displayLimit?: number;
      llmLimit?: number;
      querySpec?: import('../types/queryTransformation').QuerySpec;
      conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>;
      attachedDocuments?: Array<{ docId: string; docName: string; s3Key: string; uploadedAt: string }>;
      taskPlan?: import('../types/taskPlanning').TaskPlan;
      // Dynamic filtering options
      rerankerMinScore?: number;  // Min reranker score threshold (default: 0.7)
      useDynamicLimit?: boolean;  // Enable dynamic filtering (default: true)
      maxDynamicLimit?: number;   // Max chunks even if all pass (default: 50)
    } = {},
    chatOptions?: ChatRequestOptions
  ): Promise<any> {
    const startTime = Date.now();
    let retrievalStart = Date.now();
    let rerankingStart = 0;
    let generationStart = 0;

    try {
      // Import new services
      const { planTask } = await import('./taskPlanningService');
      const { contextualRetrieve } = await import('./contextualRetrievalService');
      const { multiQueryRetrieve } = await import('./multiQueryRagService');
      const { recursiveRetrieve } = await import('./recursiveRagService');
      const { rerankResults } = await import('./rerankingService');
      const { selectChunksForLLM, handleLargeDocumentSet } = await import('../utils/contextWindowManager');
      const { getCachedEmbedding, setCachedEmbedding } = await import('./ragCacheService');
      const { calculateCostEstimate } = await import('./monitoringService');

      // Get or create task plan
      let taskPlan = searchOptions.taskPlan;
      if (!taskPlan && searchOptions.querySpec) {
        taskPlan = await planTask(
          userInput,
          searchOptions.querySpec,
          searchOptions.conversationHistory ? {
            recentMessages: searchOptions.conversationHistory
          } : undefined
        );
      }

      // Determine retrieval strategy from QuerySpec or task plan
      const retrievalStrategy = searchOptions.querySpec?.retrievalStrategy || taskPlan?.retrievalStrategy;
      const strategy = taskPlan?.subTasks?.[0]?.searchStrategy || 'contextual';
      const effectiveQuery = searchOptions.querySpec?.query_text || userInput;
      
      // Log the final query used for OpenSearch

      // Check for exact match patterns - override strategy if detected
      const { hasExactMatchPattern, isExactMatchQuery } = await import('../utils/exactMatchDetection');
      const isExactMatch = isExactMatchQuery(effectiveQuery, searchOptions.querySpec) || hasExactMatchPattern(effectiveQuery);
      
      // Check cache for embedding
      let queryVector: number[];
      const cachedEmbedding = await getCachedEmbedding(effectiveQuery);
      if (cachedEmbedding) {
        queryVector = cachedEmbedding.vector;
      } else {
        // Use retry logic for embedding generation
        const embeddingRetryMaxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
        const embeddingRetryInitialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '500', 10);
        
        const embedding = await callWithRetry(
          () => embed(effectiveQuery),
          'embedding generation (enhanced RAG)',
          {
            maxRetries: embeddingRetryMaxRetries,
            initialDelay: embeddingRetryInitialDelay,
            maxDelay: 5000,
            backoffFactor: 2
          }
        );
        queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
        await setCachedEmbedding(effectiveQuery, Array.isArray(embedding) ? embedding[0] : embedding);
      }

      // Perform retrieval based on strategy
      let retrievalResult: any = null;
      retrievalStart = Date.now();

      // Route based on retrievalStrategy from QuerySpec
      const { RetrievalStrategy } = await import('../types/taskPlanning');
      
      // Skip ACE/RAG if we have exactIdentifiers - use deterministic mode instead
      const hasExactIdsForACE = searchOptions.querySpec?.exactIdentifiers && 
                                searchOptions.querySpec.exactIdentifiers.length > 0;
      
      if (hasExactIdsForACE && searchOptions.querySpec?.intent === 'LISTING_REPORT') {
        logger.info('⏭️ Skipping ACE/RAG - using deterministic mode with exactIdentifiers:', {
          exactIdentifiers: searchOptions.querySpec.exactIdentifiers,
          intent: searchOptions.querySpec.intent
        });
        // Set retrievalResult to empty to prevent errors downstream when deterministic mode handles it
        retrievalResult = { chunks: [], documents: [], totalCount: 0 };
        // Will be handled by deterministic mode check below
      } else if (isExactMatch) {
        // For exact match queries - run ACE in parallel with simple hybrid search (ACE is permanent)
        logger.info('🎯 Using exact match query with ACE (parallel execution - ACE is permanent)', { 
          isExactMatch
        });
        const { executeParallelRetrieval } = await import('./parallelRetrievalService');
        const { mergeRetrievalResults } = await import('./contextMergerService');
        const { searchChunksHybrid } = await import('./searchService');

        // Execute simple hybrid search and ACE in parallel
        const [simpleResult, aceParallelResult] = await Promise.allSettled([
          // Simple hybrid search (primary for exact matches)
          (async () => {
            const chunks = await searchChunksHybrid(queryVector, effectiveQuery, {
              size: Math.max(searchOptions.maxResults || 50, 100),
              tenantId: searchOptions.tenantId,
              docId: searchOptions.docId,
              minScore: searchOptions.minScore || 0.6,
              querySpec: searchOptions.querySpec
            });
            return {
              chunks,
              documents: [],
              totalCount: chunks.length,
              searchTime: 0,
              strategy: 'hybrid-exact' as any,
              metadata: {
                exactMatchDetected: isExactMatch
              }
            };
          })(),
          // ACE strategy via parallel retrieval (always enabled)
          executeParallelRetrieval({
            query: effectiveQuery,
            primaryStrategy: 'contextual',
            querySpec: searchOptions.querySpec,
            taskPlan: taskPlan,
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            maxResults: Math.max(searchOptions.maxResults || 50, 50),
            minScore: searchOptions.minScore,
            skipACE: false // Always run ACE - it's permanent
          })
        ]);

        const primaryChunks = simpleResult.status === 'fulfilled' ? simpleResult.value.chunks : [];
        const aceResult = aceParallelResult.status === 'fulfilled' ? aceParallelResult.value : null;
        const aceChunks = aceResult?.aceResult?.chunks || [];

        // Merge results from simple hybrid and ACE
        const resultsToMerge = [
          { chunks: primaryChunks, documents: [], totalCount: primaryChunks.length, searchTime: 0, strategy: 'hybrid-exact' as any, metadata: { exactMatchDetected: isExactMatch } },
          ...(aceChunks.length > 0 ? [{ chunks: aceChunks, documents: [], totalCount: aceChunks.length, searchTime: 0, strategy: 'hybrid' as any, metadata: {} }] : [])
        ];

        const mergedResult = mergeRetrievalResults(resultsToMerge);

        retrievalResult = {
          ...mergedResult,
          chunks: mergedResult.chunks,
          totalCount: mergedResult.chunks.length
        };
      } else if (retrievalStrategy === RetrievalStrategy.SIMPLE_HYBRID) {
        // SIMPLE_HYBRID - run ACE alongside simple hybrid search
        logger.info('🎯 Using SIMPLE_HYBRID strategy with ACE (parallel execution)', {});
        const { executeParallelRetrieval } = await import('./parallelRetrievalService');
        const { mergeRetrievalResults } = await import('./contextMergerService');
        const { searchChunksHybrid } = await import('./searchService');

        // Execute simple hybrid search and ACE in parallel
        const [simpleResult, aceParallelResult] = await Promise.allSettled([
          // Simple hybrid search
          (async () => {
            const chunks = await searchChunksHybrid(queryVector, effectiveQuery, {
              size: Math.max(searchOptions.maxResults || 50, 100),
              tenantId: searchOptions.tenantId,
              docId: searchOptions.docId,
              minScore: searchOptions.minScore || 0.6,
              querySpec: searchOptions.querySpec
            });
            return {
              chunks,
              documents: [],
              totalCount: chunks.length,
              searchTime: 0,
              strategy: 'hybrid' as any,
              metadata: {}
            };
          })(),
          // ACE strategy via parallel retrieval
          executeParallelRetrieval({
            query: effectiveQuery,
            primaryStrategy: 'contextual',
            querySpec: searchOptions.querySpec,
            taskPlan: taskPlan,
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            maxResults: Math.max(searchOptions.maxResults || 50, 50),
            minScore: searchOptions.minScore,
            skipACE: false // Always run ACE
          })
        ]);

        const primaryChunks = simpleResult.status === 'fulfilled' ? simpleResult.value.chunks : [];
        const aceResult = aceParallelResult.status === 'fulfilled' ? aceParallelResult.value : null;
        const aceChunks = aceResult?.aceResult?.chunks || [];

        // Merge results from simple hybrid and ACE
        const resultsToMerge = [
          { chunks: primaryChunks, documents: [], totalCount: primaryChunks.length, searchTime: 0, strategy: 'hybrid' as any, metadata: {} },
          ...(aceChunks.length > 0 ? [{ chunks: aceChunks, documents: [], totalCount: aceChunks.length, searchTime: 0, strategy: 'hybrid' as any, metadata: {} }] : [])
        ];

        const mergedResult = mergeRetrievalResults(resultsToMerge);

        retrievalResult = {
          ...mergedResult,
          chunks: mergedResult.chunks,
          totalCount: mergedResult.chunks.length
        };
      } else if (retrievalStrategy === RetrievalStrategy.ACE_COMPLEX) {
        // Use parallel retrieval: ACE + primary strategy
        const { executeParallelRetrieval } = await import('./parallelRetrievalService');
        const { mergeRetrievalResults } = await import('./contextMergerService');

        // Determine primary strategy
        const primaryStrategy = (strategy === 'recursive' && taskPlan) 
          ? 'recursive' 
          : (strategy === 'multi-query' ? 'multi-query' : 'contextual');

        logger.info('🎯 Using ACE_COMPLEX strategy with parallel retrieval', { primaryStrategy });

        // Execute parallel retrieval (ACE + primary)
        const parallelResult = await executeParallelRetrieval({
          query: effectiveQuery,
          primaryStrategy: primaryStrategy as any,
          querySpec: searchOptions.querySpec,
          taskPlan: taskPlan,
          tenantId: searchOptions.tenantId,
          docId: searchOptions.docId,
          maxResults: Math.max(searchOptions.maxResults || 50, 100),
          minScore: searchOptions.minScore,
          skipACE: false // Run ACE for ACE_COMPLEX strategy
        });

        // Merge results from both strategies
        const resultsToMerge = [
          parallelResult.primaryResult,
          ...(parallelResult.aceResult ? [parallelResult.aceResult] : [])
        ];

        const mergedResult = mergeRetrievalResults(resultsToMerge);

        // Update retrieval result with merged chunks (before reranking)
        retrievalResult = {
          ...mergedResult,
          chunks: mergedResult.chunks,
          totalCount: mergedResult.chunks.length
        };
      } else {
        // PRIMARY_MULTI_QUERY strategy - always run ACE alongside primary strategy
        const { executeParallelRetrieval } = await import('./parallelRetrievalService');
        const { mergeRetrievalResults } = await import('./contextMergerService');

        // Determine primary strategy
        const primaryStrategy = (strategy === 'recursive' && taskPlan) 
          ? 'recursive' 
          : (strategy === 'multi-query' ? 'multi-query' : 'contextual');

        logger.info('🎯 Using PRIMARY_MULTI_QUERY strategy with ACE (parallel execution)', { primaryStrategy });

        // Execute parallel retrieval with ACE (always enabled)
        // For exhaustive retrieval, use much higher limits
        const requiresExhaustive = searchOptions.querySpec?.retrievalCharacteristics?.requiresExhaustiveRetrieval === true;
        const defaultMaxResults = requiresExhaustive 
          ? (searchOptions.querySpec?.retrievalCharacteristics?.maxRetrievalSize || 5000)  // High limit for exhaustive
          : Math.max(searchOptions.maxResults || 100, 100);  // Increased default from 50 to 100
        
        const parallelResult = await executeParallelRetrieval({
          query: effectiveQuery,
          primaryStrategy: primaryStrategy as any,
          querySpec: searchOptions.querySpec,
          taskPlan: taskPlan,
          tenantId: searchOptions.tenantId,
          docId: searchOptions.docId,
          maxResults: defaultMaxResults,
          minScore: searchOptions.minScore,
          skipACE: false // Always run ACE alongside primary strategy
        });

        // Merge results from both primary and ACE strategies
        const resultsToMerge = [
          parallelResult.primaryResult,
          ...(parallelResult.aceResult ? [parallelResult.aceResult] : [])
        ];

        const mergedResult = mergeRetrievalResults(resultsToMerge);

        // Use merged results (primary + ACE)
        retrievalResult = {
          ...mergedResult,
          chunks: mergedResult.chunks,
          totalCount: mergedResult.chunks.length
        };
      }

      const retrievalLatency = Date.now() - retrievalStart;

      // Ensure retrievalResult is defined
      if (!retrievalResult) {
        logger.error('❌ retrievalResult is undefined - this should not happen');
        retrievalResult = { chunks: [], documents: [], totalCount: 0 };
      }

      // Rerank results FIRST (before diversity selection) if enabled (skip for exact match queries to preserve exact matches)
      let rerankedChunks = retrievalResult.chunks;
      if (retrievalResult.chunks.length > 0 && !isExactMatch) {
        rerankingStart = Date.now();
        
        // Detect relationship/entity queries - use lower threshold
        const { isRelationshipQuery } = await import('../utils/queryTypeDetection');
        const isRelationship = isRelationshipQuery(effectiveQuery, searchOptions.querySpec);
        
        // Use adaptive threshold: lower for relationship queries, standard for others
        // Controller passes 0.6, but we can go even lower for relationship queries
        const baseRerankerMinScore = searchOptions.rerankerMinScore ?? 0.6;
        const rerankerMinScore = isRelationship 
          ? Math.min(baseRerankerMinScore, 0.4)  // Even lower threshold for relationship queries (0.4)
          : baseRerankerMinScore;
        
        const useDynamicLimit = searchOptions.useDynamicLimit !== false; // Default to true
        // Don't limit here - hybrid approach will handle selection and summarization
        // Set a high limit to ensure all relevant chunks are considered
        const maxDynamicLimit = searchOptions.maxDynamicLimit || 200; // Increased from 50 to 200
        
        if (useDynamicLimit) {
          // Rerank all chunks and filter by score threshold, but don't limit count
          // Hybrid approach will handle the final selection and summarization
          rerankedChunks = await rerankResults(
            effectiveQuery,
            retrievalResult.chunks,
            {
              returnAll: true,
              minScore: rerankerMinScore,
              maxLimit: maxDynamicLimit // High limit - hybrid will decide what to use
            }
          );
          
          // FALLBACK: If too few chunks passed threshold, include more
          // For relationship queries, be more lenient
          const minChunksThreshold = isRelationship ? 10 : 5;
          if (rerankedChunks.length < minChunksThreshold && retrievalResult.chunks.length > 0) {
            logger.warn('⚠️ Too few chunks passed reranker threshold, using fallback', {
              qualifiedChunks: rerankedChunks.length,
              minRequired: minChunksThreshold,
              totalRetrieved: retrievalResult.chunks.length,
              isRelationshipQuery: isRelationship
            });
            
            // Include top chunks even if below threshold, but prioritize those that passed
            const chunksNotIncluded = retrievalResult.chunks
              .filter((c: any) => !rerankedChunks.some((fc: any) => fc.chunk_id === c.chunk_id));
            
            // Add top chunks that didn't pass threshold
            const chunksToAdd = chunksNotIncluded.slice(0, Math.max(minChunksThreshold, maxDynamicLimit - rerankedChunks.length));
            rerankedChunks = [...rerankedChunks, ...chunksToAdd];
            
            logger.info('🔄 Fallback applied:', {
              originalQualified: rerankedChunks.length - chunksToAdd.length,
              fallbackAdded: chunksToAdd.length,
              finalCount: rerankedChunks.length,
              avgScore: rerankedChunks.length > 0 
                ? rerankedChunks.reduce((sum: number, c: any) => sum + (c.score || 0), 0) / rerankedChunks.length 
                : 0
            });
          }
          
          logger.info('🎯 Dynamic filtering enabled:', {
            isRelationshipQuery: isRelationship,
            rerankerMinScore,
            maxDynamicLimit,
            qualifiedChunks: rerankedChunks.length,
            totalRetrieved: retrievalResult.chunks.length
          });
        } else {
          // Fallback: rerank but don't limit - let hybrid handle it
          // Pass a high number to ensure all reranked chunks are considered
          rerankedChunks = await rerankResults(
            effectiveQuery,
            retrievalResult.chunks,
            Math.max(searchOptions.llmLimit || 20, 200) // At least 200, let hybrid decide
          );
        }
        
        const rerankingLatency = Date.now() - rerankingStart;
        logger.info('✅ Reranking complete:', { 
          latency: rerankingLatency, 
          results: rerankedChunks.length,
          method: useDynamicLimit ? 'dynamic' : 'fixed',
          isRelationshipQuery: isRelationship
        });
      } else if (isExactMatch) {
        logger.info('⏭️ Skipping reranking for exact match query to preserve exact matches');
        // Don't limit here - let hybrid approach handle it to ensure all chunks are considered
        rerankedChunks = retrievalResult.chunks;
      }

      // NOW apply diversity-aware chunk selection using reranked scores
      let finalChunks = rerankedChunks;
      if (rerankedChunks.length > 0 && !isExactMatch) {
        const { selectDiverseChunks } = await import('./multiDocumentAnalyzer');
        finalChunks = await selectDiverseChunks(
          rerankedChunks,
          {
            query: effectiveQuery,
            relevanceWeight: 0.7,
            diversityWeight: 0.3,
            minDocumentsForDiversity: 3,
            maxDocumentsToAnalyze: 20
          },
          Math.max(searchOptions.maxResults || 50, 100)
        );
        
        logger.info('🎯 Diversity selection complete:', {
          inputChunks: rerankedChunks.length,
          outputChunks: finalChunks.length
        });
      }

      // Apply context window management with hybrid approach
      // ALWAYS use hybrid when we have more chunks than can fit in context window
      const model = chatOptions?.model || getDefaultModel();
      
      // Build answer type map from diversity analysis if available
      let answerTypeMap: Map<string, import('../types/retrievalStrategies').AnswerTypeCategory[]> | undefined;
      if (finalChunks.length > 0 && !isExactMatch) {
        try {
          const { analyzeDocumentDiversity } = await import('./multiDocumentAnalyzer');
          const diversityAnalyses = await analyzeDocumentDiversity(finalChunks, {
            query: effectiveQuery,
            relevanceWeight: 0.7,
            diversityWeight: 0.3,
            minDocumentsForDiversity: 2,
            maxDocumentsToAnalyze: 20
          });
          
          // Build map: doc_id -> answer types
          answerTypeMap = new Map();
          for (const analysis of diversityAnalyses) {
            if (analysis.answerTypes.length > 0) {
              answerTypeMap.set(analysis.doc_id, analysis.answerTypes);
            }
          }
          
          logger.info('📊 Answer type map built:', {
            documentsWithTypes: answerTypeMap.size,
            uniqueAnswerTypes: new Set(Array.from(answerTypeMap.values()).flat()).size
          });
        } catch (error) {
          logger.warn('Failed to build answer type map, continuing without it:', error);
        }
      }

      // DIAGNOSTIC: Log chunk count and characteristics BEFORE master-slave decision
      logger.info('🔍 Master-Slave Decision Check:', {
        finalChunksCount: finalChunks.length,
        hasQuerySpec: !!searchOptions.querySpec,
        hasCharacteristics: !!searchOptions.querySpec?.retrievalCharacteristics,
        characteristics: searchOptions.querySpec?.retrievalCharacteristics ? {
          requiresExhaustiveRetrieval: searchOptions.querySpec.retrievalCharacteristics.requiresExhaustiveRetrieval,
          needsStructuredOutput: searchOptions.querySpec.retrievalCharacteristics.needsStructuredOutput,
          maxRetrievalSize: searchOptions.querySpec.retrievalCharacteristics.maxRetrievalSize
        } : null,
        MASTER_SLAVE_THRESHOLD: 20,
        FORCE_MASTER_SLAVE: process.env.FORCE_MASTER_SLAVE === 'true'
      });

      // Determine processing mode: Deterministic vs RAG
      const characteristics = searchOptions.querySpec?.retrievalCharacteristics;
      const requiresExhaustive = characteristics?.requiresExhaustiveRetrieval === true;
      const needsStructured = characteristics?.needsStructuredOutput === true;
      // Use deterministic mode if we have exactIdentifiers (from Step 1 extraction)
      const hasExactIdsForDeterministic = searchOptions.querySpec?.exactIdentifiers && 
                                          searchOptions.querySpec.exactIdentifiers.length > 0;
      
      const useDeterministicMode = 
        characteristics?.useDeterministicMode === true ||
        (searchOptions.querySpec?.intent === 'LISTING_REPORT' && hasExactIdsForDeterministic) ||
        (requiresExhaustive && 
         hasExactIdsForDeterministic &&
         needsStructured);

      // DETERMINISTIC MODE: Guarantee completeness with filter-based search
      if (useDeterministicMode && searchOptions.querySpec) {
        console.log('🎯 ===== USING DETERMINISTIC MODE (Filter-based, no vector search) =====');
        logger.info('🎯 Using DETERMINISTIC MODE for structured listing query:', {
          intent: searchOptions.querySpec.intent,
          hasExactCodes: characteristics?.hasExactCodes?.length || 0,
          requiresExhaustive,
          needsStructured
        });

        // Step 1: Deterministic retrieval (ALL matching docs via filters)
        const { searchChunksDeterministic } = await import('./searchService');
        const deterministicChunks = await searchChunksDeterministic(
          searchOptions.querySpec,
          {
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId
          }
        );

        logger.info('✅ Deterministic retrieval complete:', {
          totalChunks: deterministicChunks.length,
          uniqueDocs: new Set(deterministicChunks.map(c => c.doc_id)).size
        });

        // Step 1.5: Prepare RAG context to reduce token usage (extract relevant snippets)
        const { prepareRagContext } = await import('./ragContextPreparationService');
        const preparedContext = await prepareRagContext(
          deterministicChunks,
          userInput,
          searchOptions.querySpec
        );

        logger.info('✅ RAG context preparation complete:', {
          originalChunks: deterministicChunks.length,
          preparedSnippets: preparedContext.textSnippets.length,
          tokenReduction: preparedContext.reductionStats ? `${preparedContext.reductionStats.reductionPercentage.toFixed(1)}%` : 'N/A',
          uniqueDocs: preparedContext.uniqueDocumentUrls.size
        });

        // Step 2: Check if structured extraction is actually needed
        const { isStructuredExtractionNeeded } = await import('./structuredExtractionService');
        const needsStructuredExtraction = await isStructuredExtractionNeeded(searchOptions.querySpec);

        logger.info('🔍 Checking if structured extraction is needed:', {
          needsStructuredOutput: characteristics?.needsStructuredOutput,
          needsStructuredExtraction,
          query: userInput.substring(0, 100)
        });

        let formattedResponse: string;
        generationStart = Date.now();

        if (needsStructuredExtraction) {
          // Step 2a: Extract structured data from prepared chunks (reduced token count)
          // Merge prepared text snippets with original chunk metadata
          const preparedChunksAsSearchResults: import('./searchService').SearchResult[] = preparedContext.textSnippets.map((snippet, index) => {
            const originalChunk = deterministicChunks[snippet.originalChunkIndex];
            return {
              chunk_id: originalChunk?.chunk_id || `chunk-${index}`,
              doc_id: originalChunk?.doc_id || '',
              text: snippet.text,
              original_file_name: originalChunk?.original_file_name,
              page_number: originalChunk?.page_number,
              section_title: originalChunk?.section_title,
              s3_url: snippet.s3Url || originalChunk?.s3_url,
              score: originalChunk?.score || 0,
              metadata: originalChunk?.metadata || {}
            };
          });
          
          const { extractStructuredDataFromChunks } = await import('./structuredExtractionService');
          const structuredData = await extractStructuredDataFromChunks(
            preparedChunksAsSearchResults,
            searchOptions.querySpec
          );

          logger.info('✅ Structured extraction complete:', {
            lineItems: structuredData.length,
            uniquePOs: new Set(structuredData.map(i => i.poNumber).filter(Boolean)).size,
            uniqueInvoices: new Set(structuredData.map(i => i.invoiceNumber).filter(Boolean)).size
          });

          // Step 3: Format with LLM (master-slave for large datasets or many chunks)
          const MASTER_SLAVE_FORMATTING_THRESHOLD = 100; // Use master-slave if > 100 structured items
          const MASTER_SLAVE_CHUNK_THRESHOLD = 50; // Use master-slave if > 50 prepared chunks
          const shouldUseMasterSlaveForFormatting = 
            structuredData.length > MASTER_SLAVE_FORMATTING_THRESHOLD ||
            preparedContext.textSnippets.length > MASTER_SLAVE_CHUNK_THRESHOLD;

          if (shouldUseMasterSlaveForFormatting) {
            // Use master-slave RAG for processing (NOT just formatting)
            // This ensures prepared chunks with S3 URLs are used properly
            logger.info('📊 Using master-slave RAG for large dataset:', {
              lineItems: structuredData.length,
              preparedSnippets: preparedContext.textSnippets.length,
              reason: structuredData.length > MASTER_SLAVE_FORMATTING_THRESHOLD 
                ? 'structuredData.length > 100' 
                : 'textSnippets.length > 50'
            });
            
            // Merge prepared text snippets with original chunk metadata for master-slave RAG
            const preparedChunksAsSearchResults: import('./searchService').SearchResult[] = preparedContext.textSnippets.map((snippet, index) => {
              const originalChunk = deterministicChunks[snippet.originalChunkIndex];
              return {
                chunk_id: originalChunk?.chunk_id || `chunk-${index}`,
                doc_id: originalChunk?.doc_id || '',
                text: snippet.text,
                original_file_name: originalChunk?.original_file_name,
                page_number: originalChunk?.page_number,
                section_title: originalChunk?.section_title,
                s3_url: snippet.s3Url || originalChunk?.s3_url, // CRITICAL: Preserve S3 URLs
                s3_key: originalChunk?.metadata?.s3_key,
                score: originalChunk?.score || 0,
                metadata: originalChunk?.metadata || {}
              };
            });

            // Use master-slave RAG service (not just formatting function)
            const { processWithMasterSlave } = await import('./masterSlaveRagService');
            const masterSlaveResult = await processWithMasterSlave(
              userInput,
              preparedChunksAsSearchResults, // Pass prepared chunks with S3 URLs
              searchOptions.querySpec,
              {
                tenantId: searchOptions.tenantId,
                maxIterations: 7, // Increased from 3 to 7 for complex queries
                chunksPerSlave: 50
              }
            );

            formattedResponse = masterSlaveResult.finalResponse;
            
            // Note: preparedChunksAsSearchResults will be used for source building
            // via preparedContext.textSnippets merged with original chunks in the source building section below
          } else {
            // Single LLM call for formatting
            logger.info('📝 Using single LLM call for formatting:', {
              lineItems: structuredData.length,
              preparedSnippets: preparedContext.textSnippets.length
            });
            formattedResponse = await formatStructuredData(
              userInput,
              structuredData,
              searchOptions.querySpec
            );
          }
      } else {
        // Step 2b: Skip structured extraction - format snippets directly
        // Use master-slave if we have many prepared chunks
        const MASTER_SLAVE_CHUNK_THRESHOLD = 50;
        const shouldUseMasterSlave = preparedContext.textSnippets.length > MASTER_SLAVE_CHUNK_THRESHOLD;

        if (shouldUseMasterSlave) {
          logger.info('📊 Using master-slave for formatting many chunks (no structured extraction):', {
            preparedSnippets: preparedContext.textSnippets.length
          });
          
          // Merge prepared text snippets with original chunk metadata for master-slave
          const preparedChunksAsSearchResults: import('./searchService').SearchResult[] = preparedContext.textSnippets.map((snippet, index) => {
            const originalChunk = deterministicChunks[snippet.originalChunkIndex];
            return {
              chunk_id: originalChunk?.chunk_id || `chunk-${index}`,
              doc_id: originalChunk?.doc_id || '',
              text: snippet.text,
              original_file_name: originalChunk?.original_file_name,
              page_number: originalChunk?.page_number,
              section_title: originalChunk?.section_title,
              s3_url: snippet.s3Url || originalChunk?.s3_url,
              score: originalChunk?.score || 0,
              metadata: originalChunk?.metadata || {}
            };
          });

          // Use master-slave RAG for processing
          const { processWithMasterSlave } = await import('./masterSlaveRagService');
          const masterSlaveResult = await processWithMasterSlave(
            userInput,
            preparedChunksAsSearchResults,
            searchOptions.querySpec,
            {
              tenantId: searchOptions.tenantId,
              maxIterations: 2, // Fewer iterations for non-structured queries
              chunksPerSlave: 50 // Adaptive will handle large sets
            }
          );

          formattedResponse = masterSlaveResult.finalResponse;
        } else {
          logger.info('⏭️ Skipping structured extraction - formatting snippets directly (single LLM call):', {
            preparedSnippets: preparedContext.textSnippets.length
          });
          
          // Build context from prepared text snippets (already filtered and reduced)
          const snippets = preparedContext.textSnippets.map((snippet, index) => {
            const originalChunk = deterministicChunks[snippet.originalChunkIndex];
            const docName = originalChunk?.original_file_name || `Document ${index + 1}`;
            const pageInfo = originalChunk?.page_number ? ` (Page ${originalChunk.page_number})` : '';
            return `[${docName}${pageInfo}]\n${snippet.text}`;
          }).join('\n\n---\n\n');

          const prompt = `Query: ${userInput}

Relevant document snippets found:
${snippets}

Instructions:
1. Answer the query based on the document snippets provided
2. List all matching documents/invoices/POs found
3. Include relevant details from each snippet
4. If the query asks for "all" items, ensure all items are included
5. Present in clear, organized format

Response:`;

          formattedResponse = (await chat([
            { 
              role: 'system', 
              content: 'You are a document search assistant. Answer queries based on the provided document snippets. List all matching items clearly and comprehensively.' 
            },
            { role: 'user', content: prompt }
          ], {
            maxTokens: 4000,
            temperature: 0.1
          })).text;
        }

        const generationLatency = Date.now() - generationStart;
        const totalLatency = Date.now() - startTime;

        // Build sources from prepared text snippets (which have S3 URLs preserved)
        // Merge prepared text snippets with original chunk metadata
        let chunksForSources: Array<{
          chunk_id: string;
          doc_id: string;
          original_file_name?: string;
          s3_url?: string;
          s3_key?: string;
          text: string;
          score: number;
          page_number?: number;
          section_title?: string;
          clause_number?: string;
          source_context?: string;
        }>;
        let sources: ChatResponse['sources'] = [];
        let documentMatches: DocumentMatch[] = [];

        try {
          if (preparedContext && preparedContext.textSnippets && preparedContext.textSnippets.length > 0) {
            logger.info('📋 Using prepared text snippets for sources (with S3 URLs):', {
              preparedSnippetsCount: preparedContext.textSnippets.length
            });
            chunksForSources = preparedContext.textSnippets.map((snippet, index) => {
              const originalChunk = deterministicChunks[snippet.originalChunkIndex];
              return {
                chunk_id: originalChunk?.chunk_id || `chunk-${index}`,
                doc_id: originalChunk?.doc_id || '',
                original_file_name: originalChunk?.original_file_name,
                s3_url: snippet.s3Url || originalChunk?.s3_url, // CRITICAL: Use S3 URL from prepared context
                s3_key: originalChunk?.metadata?.s3_key,
                text: snippet.text || '',
                score: originalChunk?.score || 0,
                page_number: originalChunk?.page_number,
                section_title: originalChunk?.section_title,
                clause_number: originalChunk?.metadata?.clause_number,
                source_context: originalChunk?.metadata?.source_context
              };
            });
          } else {
            logger.info('📋 Using deterministic chunks for sources (fallback):', {
              deterministicChunksCount: deterministicChunks.length,
              hasPreparedContext: !!preparedContext,
              preparedSnippetsCount: preparedContext?.textSnippets?.length || 0
            });
            chunksForSources = deterministicChunks.map((chunk, index) => ({
              chunk_id: chunk.chunk_id || `chunk-${index}`,
              doc_id: chunk.doc_id || '',
              original_file_name: chunk.original_file_name,
              s3_url: chunk.s3_url,
              s3_key: chunk.s3_key,
              text: chunk.text || '',
              score: chunk.score || 0,
              page_number: chunk.page_number,
              section_title: chunk.section_title,
              clause_number: chunk.clause_number,
              source_context: chunk.source_context
            }));
          }

          const { buildSources } = await import('./helpers/responseHelpers');
          sources = await buildSources(chunksForSources) || [];
          
          // Build document matches from chunksForSources (prepared chunks with S3 URLs)
          const docMap = new Map<string, {
            docId: string;
            docName: string;
            s3Key?: string;
            s3Url?: string;
            bestScore: number;
            totalMatches: number;
            pageNumbers: Set<number>;
            topSnippets: Array<{ chunk_id: string; text: string; score: number }>;
          }>();

          for (const chunk of chunksForSources) {
            const docId = chunk.doc_id || '';
            if (!docId) continue;

            if (!docMap.has(docId)) {
              docMap.set(docId, {
                docId,
                docName: chunk.original_file_name || '',
                s3Key: chunk.s3_key,
                s3Url: chunk.s3_url, // Preserve S3 URL
                bestScore: chunk.score || 0,
                totalMatches: 1,
                pageNumbers: new Set(),
                topSnippets: []
              });
            }

            const docEntry = docMap.get(docId)!;
            docEntry.bestScore = Math.max(docEntry.bestScore, chunk.score || 0);
            docEntry.totalMatches++;
            if (chunk.page_number !== undefined) {
              docEntry.pageNumbers.add(chunk.page_number);
            }
            // Preserve S3 URL if not already set
            if (chunk.s3_url && !docEntry.s3Url) {
              docEntry.s3Url = chunk.s3_url;
            }
            if (chunk.s3_key && !docEntry.s3Key) {
              docEntry.s3Key = chunk.s3_key;
            }
            if (docEntry.topSnippets.length < 3 && chunk.text) {
              docEntry.topSnippets.push({
                chunk_id: chunk.chunk_id || '',
                text: chunk.text.substring(0, 200),
                score: chunk.score || 0
              });
            }
          }

          documentMatches = Array.from(docMap.values()).map(doc => ({
            doc_id: doc.docId,
            original_file_name: doc.docName,
            s3_key: doc.s3Key,
            s3_url: doc.s3Url, // Include S3 URL in document matches
            bestScore: doc.bestScore,
            totalMatches: doc.totalMatches,
            pageNumbers: Array.from(doc.pageNumbers).sort((a, b) => a - b),
            topSnippets: doc.topSnippets
          }));
        } catch (error) {
          logger.error('❌ Error building sources/document matches in deterministic mode:', error);
          // Continue with empty sources/matches - still return from deterministic mode
          sources = sources || [];
          documentMatches = documentMatches || [];
        }

        const deterministicResponse: ChatResponse = {
          text: formattedResponse,
          model: getDefaultModel(),
          sources: sources,
          documentMatches,
          llmContextChunkIds: deterministicChunks.map(c => c.chunk_id).filter(Boolean) as string[],
          usage: {
            inputTokens: 0, // Will be updated if available
            outputTokens: 0,
            totalTokens: 0
          }
        };

        logger.info('✅ Deterministic mode complete:', {
          totalLatency,
          generationLatency,
          usedStructuredExtraction: needsStructuredExtraction,
          responseLength: formattedResponse.length,
          sourcesCount: sources.length,
          documentMatchesCount: documentMatches.length
        });

        // CRITICAL: Return here to prevent RAG mode from executing
        // This ensures deterministic mode doesn't fall through to RAG mode
        logger.info('🛑 Returning from deterministic mode - RAG mode will NOT execute');
        return deterministicResponse;
      }

      // RAG MODE: Continue with existing RAG + master-slave flow
      // NOTE: This code should NOT execute if deterministic mode already ran and returned
      // If we reach here, it means deterministic mode didn't match or didn't return properly
      const MASTER_SLAVE_THRESHOLD = 20; // Use master-slave when chunks >= 20
      const FORCE_MASTER_SLAVE = process.env.FORCE_MASTER_SLAVE === 'true' || false; // Force for testing
      
      // Safety check: Don't use master-slave if we have no chunks
      // Even if FORCE_MASTER_SLAVE is true, we can't process with 0 chunks
      if (finalChunks.length === 0) {
        logger.warn('⚠️ Skipping master-slave in RAG mode: no chunks available', {
          FORCE_MASTER_SLAVE,
          reason: 'Cannot process with 0 chunks even if forced'
        });
        // Return early with empty response
        return {
          text: "No relevant documents found for your query.",
          model: getDefaultModel(),
          sources: [],
          documentMatches: [],
          llmContextChunkIds: []
        };
      }
      
      const shouldUseMasterSlave = FORCE_MASTER_SLAVE || 
                                   finalChunks.length >= MASTER_SLAVE_THRESHOLD || 
                                   (requiresExhaustive && finalChunks.length >= 20) ||
                                   (needsStructured && finalChunks.length >= 20);

      // DIAGNOSTIC: Log the decision
      const decisionReason = shouldUseMasterSlave ? (
        FORCE_MASTER_SLAVE ? 'FORCED (testing)' :
        finalChunks.length >= MASTER_SLAVE_THRESHOLD ? `chunks >= ${MASTER_SLAVE_THRESHOLD}` :
        (requiresExhaustive && finalChunks.length >= 20) ? 'exhaustive + chunks >= 20' :
        (needsStructured && finalChunks.length >= 20) ? 'structured + chunks >= 20' :
        'unknown'
      ) : 'conditions not met';
      
      console.log('🎯 Master-Slave Decision:', {
        shouldUseMasterSlave,
        reason: decisionReason,
        finalChunksLength: finalChunks.length,
        requiresExhaustive,
        needsStructured,
        FORCE_MASTER_SLAVE
      });
      
      logger.info('🎯 Master-Slave Decision:', {
        shouldUseMasterSlave,
        reason: decisionReason,
        conditions: {
          FORCE_MASTER_SLAVE,
          chunksOverThreshold: finalChunks.length >= MASTER_SLAVE_THRESHOLD,
          exhaustiveCondition: requiresExhaustive && finalChunks.length >= 20,
          structuredCondition: needsStructured && finalChunks.length >= 20,
          requiresExhaustive,
          needsStructured,
          finalChunksLength: finalChunks.length
        }
      });

      let selectedChunks: SearchResult[] = [];
      let ragContext: RagContext;
      let response: ChatResponse;

      // Set generation start time before processing
      generationStart = Date.now();

      if (shouldUseMasterSlave) {
        // Use Master-Slave architecture for large chunk sets
        console.log('🎯 ===== USING MASTER-SLAVE ARCHITECTURE =====');
        console.log('🎯 Using Master-Slave architecture:', {
          totalChunks: finalChunks.length,
          requiresExhaustive,
          needsStructured
        });
        logger.info('🎯 Using Master-Slave architecture:', {
          totalChunks: finalChunks.length,
          requiresExhaustive,
          needsStructured
        });

        const { processWithMasterSlave } = await import('./masterSlaveRagService');
        const masterSlaveResult = await processWithMasterSlave(
          userInput,
          finalChunks,
          searchOptions.querySpec,
          {
            tenantId: searchOptions.tenantId,
            maxIterations: 7, // Increased from 3 to 7 for complex queries with large document sets
            chunksPerSlave: 20
          }
        );

        // Use master-slave final response
        const masterSlaveResponse = masterSlaveResult.finalResponse;

        // Build retrieved contexts from all slave contexts for source tracking
        const allSlaveChunks: SearchResult[] = [];
        masterSlaveResult.slaveContexts.forEach(slave => {
          allSlaveChunks.push(...slave.originalChunks);
        });

        // Deduplicate chunks
        const uniqueChunks = new Map<string, SearchResult>();
        allSlaveChunks.forEach(chunk => {
          if (chunk.chunk_id && !uniqueChunks.has(chunk.chunk_id)) {
            uniqueChunks.set(chunk.chunk_id, chunk);
          }
        });
        selectedChunks = Array.from(uniqueChunks.values());

        // Build RAG context
        // Prepare RAG context: extract relevant snippets from large chunks
        const { prepareRagContext } = await import('./ragContextPreparationService');
        const preparedContext = await prepareRagContext(
          selectedChunks,
          userInput,
          searchOptions.querySpec
        );

        const retrievedContexts = preparedContext.textSnippets.map((snippet, index) => {
          const originalChunk = selectedChunks[snippet.originalChunkIndex];
          return {
            id: originalChunk?.chunk_id || `chunk-${index}`,
            text: snippet.text || '',
            score: originalChunk?.score || 0,
            metadata: {
              doc_id: originalChunk?.doc_id,
              original_file_name: originalChunk?.original_file_name,
              page_number: originalChunk?.page_number,
              section_title: originalChunk?.section_title,
              s3_url: snippet.s3Url || originalChunk?.s3_url,
              ...originalChunk?.metadata
            }
          };
        });

        ragContext = {
          systemPrompt: RAG_SYSTEM_PROMPT,
          retrievedContexts,
          fullContext: masterSlaveResponse
        };

        // Set temperature from retrieval characteristics
        const temperature = characteristics?.temperature !== undefined 
          ? characteristics.temperature 
          : (requiresExhaustive || needsStructured ? 0 : chatOptions?.temperature);
        
        const finalChatOptions = { ...chatOptions, temperature };
        
        // Use master-slave response directly (it's already aggregated)
        response = {
          text: masterSlaveResponse,
          model: model,
          usage: {
            inputTokens: 0, // Will be calculated if needed
            outputTokens: 0,
            totalTokens: 0
          }
        };

        logger.info('✅ Master-Slave RAG complete:', {
          iterations: masterSlaveResult.iterations,
          totalSlaves: masterSlaveResult.slaveContexts.length,
          totalChunksProcessed: masterSlaveResult.totalChunksProcessed,
          isComplete: masterSlaveResult.masterAnalysis.completeness.isComplete
        });
      } else {
        // Use hybrid approach for smaller chunk sets
        console.log('📊 Using Hybrid approach (NOT Master-Slave):', {
          finalChunksCount: finalChunks.length,
          threshold: MASTER_SLAVE_THRESHOLD
        });
        logger.info('📊 Using Hybrid approach (not Master-Slave):', {
          finalChunksCount: finalChunks.length,
          reason: 'Below master-slave threshold',
          threshold: MASTER_SLAVE_THRESHOLD,
          requiresExhaustive,
          needsStructured,
          decisionDetails: {
            chunksOverThreshold: finalChunks.length > MASTER_SLAVE_THRESHOLD,
            exhaustiveCondition: requiresExhaustive && finalChunks.length > 20,
            structuredCondition: needsStructured && finalChunks.length > 30
          }
        });
        
        const { selectChunksWithHybridApproach } = await import('../utils/contextWindowManager');
        const hybridResult = await selectChunksWithHybridApproach(
          finalChunks,
          model,
          userInput,
          answerTypeMap,
          searchOptions.conversationHistory,
          20 // Threshold: use hybrid when chunks > 20
        );

        // Use selected chunks from hybrid result
        selectedChunks = hybridResult.selectedChunks;
        
        // If we have summarized chunks, add them as a special chunk for sources tracking
        if (hybridResult.summarizedChunks.length > 0) {
          // Extract summary text from context (everything after the first "##" section)
          const summaryParts = hybridResult.context.split('\n\n## ');
          const summaryText = summaryParts.length > 1 
            ? summaryParts.slice(1).join('\n\n## ') 
            : hybridResult.context;
          
          selectedChunks.push({
            chunk_id: 'summarized',
            doc_id: 'multiple',
            text: summaryText,
            score: 0.7,
            original_file_name: `Summary of ${hybridResult.summarizedChunks.length} additional documents`
          } as any);
        }

        // Log retrieval stats: OpenSearch results vs LLM input
        if (retrievalResult) {
          console.log(`📊 RAG Stats: OpenSearch=${retrievalResult.chunks.length} chunks → LLM=${selectedChunks.length} chunks (${hybridResult.method})`);
        }

        logger.info('✅ Context window management complete:', {
          method: hybridResult.method,
          selectedChunks: hybridResult.selectedChunks.length,
          summarizedChunks: hybridResult.summarizedChunks.length,
          answerTypeCoverage: Array.from(hybridResult.answerTypeCoverage.entries()).map(([type, covered]) => ({
            type,
            covered
          }))
        });

        // Prepare RAG context: extract relevant snippets from large chunks
        const { prepareRagContext } = await import('./ragContextPreparationService');
        const preparedContext = await prepareRagContext(
          selectedChunks,
          userInput,
          searchOptions.querySpec
        );

        // Build RAG context - merge prepared text snippets with original chunk metadata
        const retrievedContexts = preparedContext.textSnippets.map((snippet, index) => {
          const originalChunk = selectedChunks[snippet.originalChunkIndex];
          return {
            id: originalChunk?.chunk_id || `chunk-${index}`,
            text: snippet.text || '',
            score: originalChunk?.score || 0,
            metadata: {
              doc_id: originalChunk?.doc_id,
              original_file_name: originalChunk?.original_file_name,
              page_number: originalChunk?.page_number,
              section_title: originalChunk?.section_title,
              s3_url: snippet.s3Url || originalChunk?.s3_url,
              ...originalChunk?.metadata
            }
          };
        });

        // Build RAG context - use full context from hybrid result if available
        ragContext = {
          systemPrompt: RAG_SYSTEM_PROMPT,
          retrievedContexts,
          // Include full context from hybrid approach for LLM
          fullContext: hybridResult.method === 'hybrid' ? hybridResult.context : undefined
        };

        // Generate response (generationStart already set above)
        // Set temperature from retrieval characteristics if available
        const temperature = characteristics?.temperature !== undefined 
          ? characteristics.temperature 
          : (requiresExhaustive || needsStructured ? 0 : chatOptions?.temperature);
        
        const finalChatOptions = { ...chatOptions, temperature };
        
        response = await chatWithRag(
          userInput,
          ragContext,
          finalChatOptions,
          searchOptions.conversationHistory,
          searchOptions.querySpec
        );
      }
      const generationLatency = Date.now() - generationStart;
      const totalLatency = Date.now() - startTime;

      // Calculate metrics
      const tokensUsed = response.usage?.totalTokens || 0;
      const costEstimate = calculateCostEstimate(tokensUsed, model);
      const retrievalQuality = finalChunks.length > 0
        ? finalChunks.reduce((sum: number, c: any) => sum + (c.score || 0), 0) / finalChunks.length
        : 0;

      // Track metrics
      const { trackRAGMetrics } = await import('./monitoringService');
      await trackRAGMetrics({
        queryLatency: totalLatency,
        retrievalLatency,
        rerankingLatency: rerankingStart > 0 ? Date.now() - rerankingStart : undefined,
        generationLatency,
        totalLatency,
        tokensUsed,
        costEstimate,
        retrievalQuality,
        strategy,
        taskType: taskPlan?.taskType,
        complexity: taskPlan?.estimatedComplexity
      });

      // Build document matches ONLY from chunks actually sent to LLM (selectedChunks)
      // Filter by relevance score to ensure only relevant documents are shown
      // Only show documents with score >= 0.5 (configurable threshold)
      const MIN_RELEVANCE_SCORE = 0.5;
      
      const relevantChunksForDocMatches = selectedChunks
        .filter(chunk => {
          if (chunk.chunk_id === 'summarized') return false; // Exclude summarized placeholder
          return (chunk.score || 0) >= MIN_RELEVANCE_SCORE;
        });
      
      const docMap = new Map<string, {
        doc_id: string;
        original_file_name: string;
        s3_url?: string;
        s3_key?: string;
        bestScore: number;
        totalMatches: number;
        pageNumbers: Set<number>;
        topSnippets: Array<{ chunk_id: string; text: string; score: number; page_number?: number }>;
      }>();
      
      for (const chunk of relevantChunksForDocMatches) {
        const docId = chunk.doc_id || 'unknown';
        const docName = chunk.original_file_name || docId;
        const score = chunk.score || 0;
        
        if (!docMap.has(docId)) {
          docMap.set(docId, {
            doc_id: docId,
            original_file_name: docName,
            s3_url: chunk.s3_url,
            s3_key: chunk.s3_key,
            bestScore: score,
            totalMatches: 0,
            pageNumbers: new Set<number>(),
            topSnippets: []
          });
        }
        
        const docEntry = docMap.get(docId)!;
        docEntry.totalMatches += 1;
        docEntry.bestScore = Math.max(docEntry.bestScore, score);
        
        // Always preserve s3_url and s3_key from chunks that have them
        if (chunk.s3_url) {
          docEntry.s3_url = chunk.s3_url;
        }
        
        if (chunk.s3_key) {
          docEntry.s3_key = chunk.s3_key;
        }
        
        if (chunk.page_number !== undefined && chunk.page_number !== null) {
          docEntry.pageNumbers.add(chunk.page_number);
        }
        
        // Keep top 3 snippets per document
        if (docEntry.topSnippets.length < 3 && chunk.text) {
          docEntry.topSnippets.push({
            chunk_id: chunk.chunk_id || '',
            text: chunk.text.substring(0, 300),
            score: score,
            page_number: chunk.page_number
          });
        }
      }
      
      const documentMatches: DocumentMatch[] = Array.from(docMap.values())
        .map(doc => ({
          doc_id: doc.doc_id,
          original_file_name: doc.original_file_name,
          s3_url: doc.s3_url,
          s3_key: doc.s3_key,
          bestScore: doc.bestScore,
          totalMatches: doc.totalMatches,
          pageNumbers: Array.from(doc.pageNumbers).sort((a, b) => a - b),
          topSnippets: doc.topSnippets
        }))
        .sort((a, b) => (b.totalMatches || 0) - (a.totalMatches || 0)); // Sort by chunk count descending
      
      logger.info('📚 Document matches filtered:', {
        totalRelevantChunks: relevantChunksForDocMatches.length,
        uniqueDocuments: documentMatches.length,
        avgScore: documentMatches.length > 0 
          ? documentMatches.reduce((sum, d) => sum + (d.bestScore || 0), 0) / documentMatches.length 
          : 0,
        minScore: documentMatches.length > 0 
          ? Math.min(...documentMatches.map(d => d.bestScore || 0))
          : 0
      });

      // Build sources ONLY from chunks actually sent to LLM (selectedChunks)
      // Filter out low-relevance chunks and the "summarized" placeholder chunk
      // Use same MIN_RELEVANCE_SCORE as document matches
      
      const relevantChunksForSources = selectedChunks
        .filter(chunk => {
          // Exclude the "summarized" placeholder chunk
          if (chunk.chunk_id === 'summarized') return false;
          // Only include chunks with sufficient relevance score
          const score = chunk.score || 0;
          return score >= MIN_RELEVANCE_SCORE;
        })
        .sort((a, b) => (b.score || 0) - (a.score || 0)); // Sort by score descending
      
      logger.info('📋 Filtering sources for frontend:', {
        totalSelectedChunks: selectedChunks.length,
        relevantChunks: relevantChunksForSources.length,
        minScore: MIN_RELEVANCE_SCORE,
        excludedChunks: selectedChunks.length - relevantChunksForSources.length,
        topScores: relevantChunksForSources.slice(0, 5).map(c => ({
          chunk_id: c.chunk_id,
          score: c.score,
          doc_name: c.original_file_name
        }))
      });
      
      const sources = await buildSources(
        relevantChunksForSources.map(chunk => ({
          chunk_id: chunk.chunk_id || '',
          doc_id: chunk.doc_id || '',
          original_file_name: chunk.original_file_name,
          s3_url: chunk.s3_url,
          s3_key: chunk.s3_key,
          text: chunk.text || '',
          score: chunk.score || 0,
          page_number: chunk.page_number,
          section_title: chunk.section_title,
          clause_number: chunk.clause_number
        }))
      );
      
      const finalSources = sources || [];
      
      logger.info('📊 Sources built for frontend:', {
        totalSources: finalSources.length,
        uniqueDocuments: documentMatches.length,
        selectedForLLM: selectedChunks.length,
        relevantSources: relevantChunksForSources.length,
        note: 'Only relevant chunks (score >= 0.5) included in sources'
      });

      return {
        ...response,
        sources: finalSources,
        documentMatches,
        llmContextChunkIds: selectedChunks.map(c => c.chunk_id || '')
      }
    }
  } catch (error: unknown) {
    logger.error('❌ Enhanced RAG failed:', error);
    // Fallback to standard RAG
    return chatWithSearch(userInput, searchOptions, chatOptions, searchOptions.querySpec);
  }
}

// Backward-compatible export object for existing code
/**
 * Format structured data with LLM (single call)
 */
async function formatStructuredData(
  userQuery: string,
  structuredData: import('./structuredExtractionService').StructuredLineItem[],
  querySpec: import('../types/queryTransformation').QuerySpec
): Promise<string> {
  const needsStructured = querySpec.retrievalCharacteristics?.needsStructuredOutput;
  
  // Build data summary with source document information
  const dataSummary = structuredData.map((item, index) => {
    const parts: string[] = [];
    if (item.poNumber) parts.push(`PO: ${item.poNumber}`);
    if (item.invoiceNumber) parts.push(`Invoice: ${item.invoiceNumber}`);
    if (item.specCode) parts.push(`Spec: ${item.specCode}`);
    if (item.partNumber) parts.push(`Part: ${item.partNumber}`);
    if (item.quantity !== undefined) parts.push(`Qty: ${item.quantity}`);
    if (item.manufacturer) parts.push(`Mfr: ${item.manufacturer}`);
    if (item.deliveryDate) parts.push(`Delivery: ${item.deliveryDate}`);
    if (item.amount !== undefined) parts.push(`Amount: $${item.amount}`);
    const sourceInfo = item.sourceFileName ? ` [Source: ${item.sourceFileName}]` : '';
    return `${index + 1}. ${parts.join(', ')}${sourceInfo}`;
  }).join('\n');

  const prompt = `Query: ${userQuery}

${needsStructured ? 'IMPORTANT: Format response as clear, human-readable TEXT (NOT JSON). Use markdown tables, lists, or structured text format.\n' : ''}

Structured data extracted from documents:
${dataSummary}

Instructions:
1. Answer the query based on the structured data provided
2. ${needsStructured ? 'Format as a clear, readable markdown table or structured list with all requested fields. DO NOT return JSON - return formatted TEXT only.' : 'Present in clear, organized format'}
3. Include all items found
4. If the query asks for "all" items, ensure all items are included
5. Group by relevant criteria if appropriate (e.g., by PO number, by invoice, by date)
6. Include source document names when available (shown in brackets)
7. Format as natural language text with markdown tables/lists, NOT JSON or code blocks
8. Use proper markdown formatting for tables and lists

CRITICAL: Return formatted TEXT only, NOT JSON. Use markdown tables or lists for structured data.

Response (formatted text only, NOT JSON):`;

  const response = await chat([
    { 
      role: 'system', 
      content: 'You are a data formatting assistant. Format structured data into clear, human-readable TEXT responses (NOT JSON). Use markdown tables, lists, or structured text format. Always return formatted text, never JSON or code blocks.' 
    },
    { role: 'user', content: prompt }
  ], {
    maxTokens: 4000,
    temperature: 0.1 // Low temperature for consistent formatting
  });

  return response.text;
}

/**
 * Format structured data with master-slave (for large datasets)
 */
async function formatStructuredDataWithMasterSlave(
  userQuery: string,
  structuredData: import('./structuredExtractionService').StructuredLineItem[],
  querySpec: import('../types/queryTransformation').QuerySpec
): Promise<string> {
  logger.info('📊 Formatting large structured dataset with master-slave:', {
    lineItems: structuredData.length
  });

  // Split data into batches (100 items per slave)
  const BATCH_SIZE = 100;
  const batches: import('./structuredExtractionService').StructuredLineItem[][] = [];
  for (let i = 0; i < structuredData.length; i += BATCH_SIZE) {
    batches.push(structuredData.slice(i, i + BATCH_SIZE));
  }

  logger.info(`📦 Split into ${batches.length} batches for formatting`);

  // Process each batch in parallel
  const batchPromises = batches.map(async (batch, index) => {
    const batchData = batch.map((item, i) => {
      const parts: string[] = [];
      if (item.poNumber) parts.push(`PO: ${item.poNumber}`);
      if (item.invoiceNumber) parts.push(`Invoice: ${item.invoiceNumber}`);
      if (item.specCode) parts.push(`Spec: ${item.specCode}`);
      if (item.partNumber) parts.push(`Part: ${item.partNumber}`);
      if (item.quantity !== undefined) parts.push(`Qty: ${item.quantity}`);
      if (item.manufacturer) parts.push(`Mfr: ${item.manufacturer}`);
      if (item.deliveryDate) parts.push(`Delivery: ${item.deliveryDate}`);
      if (item.amount !== undefined) parts.push(`Amount: $${item.amount}`);
      const sourceInfo = item.sourceFileName ? ` [Source: ${item.sourceFileName}]` : '';
      return `${i + 1}. ${parts.join(', ')}${sourceInfo}`;
    }).join('\n');

    const prompt = `Query: ${userQuery}

Format the following structured data items (batch ${index + 1} of ${batches.length}):
${batchData}

Instructions:
1. Format as a markdown table or structured list (TEXT, NOT JSON)
2. Include all items in this batch
3. Use consistent formatting
4. Include source document names when available
5. Return formatted TEXT only, NOT JSON

Formatted batch (text only, NOT JSON):`;

    const response = await chat([
      { 
        role: 'system', 
        content: 'You are a data formatting assistant. Format structured data into clear, human-readable TEXT (markdown tables or lists). Always return formatted text, never JSON.' 
      },
      { role: 'user', content: prompt }
    ], {
      maxTokens: 2000,
      temperature: 0.1
    });

    return response.text;
  });

  const batchResponses = await Promise.all(batchPromises);

  // Master aggregates all batch responses
  const aggregationPrompt = `Query: ${userQuery}

Formatted responses from multiple batches:
${batchResponses.map((resp, i) => `--- Batch ${i + 1} ---\n${resp}`).join('\n\n')}

Instructions:
1. Combine all batch responses into a single comprehensive response
2. Remove duplicates
3. Maintain consistent formatting (markdown tables or lists)
4. Ensure all items are included
5. Group by relevant criteria if appropriate
6. Return formatted TEXT only, NOT JSON

CRITICAL: Return formatted TEXT (markdown tables/lists), NOT JSON or code blocks.

Final aggregated response (text only, NOT JSON):`;

  const masterResponse = await chat([
    { 
      role: 'system', 
      content: 'You are a master coordinator. Aggregate formatted data from multiple batches into a single comprehensive TEXT response (markdown tables or lists). Always return formatted text, never JSON.' 
    },
    { role: 'user', content: aggregationPrompt }
  ], {
    maxTokens: 4000,
    temperature: 0.1
  });

  return masterResponse.text;
}

export const aiService = {
  chat,
  chatStream,
  embed,
  chatWithRag,
  chatWithRagAndFunctions,
  streamWithRag,
  translateText,
  detectLanguage,
  simpleChat,
  chatWithSearch,
  chatWithMemory,
  streamWithSearch,
  analyzeImage,
  chatWithEnhancedRAG,
};

export default aiService;


