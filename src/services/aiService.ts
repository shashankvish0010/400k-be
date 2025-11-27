import { Readable } from 'stream';

type ChatMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatMessageRole;
  content: string;
}

export interface ChatRequestOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  // Optional metadata for RAG and tracing
  metadata?: Record<string, string | number | boolean | null>;
  // Optional provider-specific controls (passed through when supported)
  reasoning?: {
    effort?: string;
  };
  text?: {
    verbosity?: string;
  };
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

// OpenAI adapter (compatible with OpenAI API and Azure OpenAI via env configuration)
class OpenAIAdapter implements AIProviderAdapter {
  private apiKey: string;
  private baseUrl: string;
  private defaultModel: string;

  constructor() {
    this.apiKey = process.env.OPENAI_API_KEY || '';
    this.baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    this.defaultModel = process.env.OPENAI_MODEL || 'gpt-5-latest';
  }

  async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
    const model = options?.model || this.defaultModel;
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
      baseUrl: this.baseUrl,
      requestBody,
      messageCount: messages.length,
      firstMessage: messages[0],
      lastMessage: messages[messages.length - 1]
    });
    
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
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
    const responseText = choice?.message?.content ?? '';
    
    if (!responseText) {
      logger.warn('⚠️ Empty response from OpenAI API:', {
        model: json.model,
        choice: choice,
        fullResponse: json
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
  }

  async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
    const model = options?.model || this.defaultModel;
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

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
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
  }

  async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
    const model = options?.model || process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
    const inputs = Array.isArray(input) ? input : [input];
    
    logger.info('🔗 OpenAI Adapter embed called:', {
      model,
      inputCount: inputs.length,
      inputLengths: inputs.map(i => i.length),
      totalCharacters: inputs.reduce((sum, i) => sum + i.length, 0),
      baseUrl: this.baseUrl
    });
    
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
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
}

// Anthropic adapter (messages coerced into single prompt)
class AnthropicAdapter implements AIProviderAdapter {
  private apiKey: string;
  private baseUrl: string;
  private defaultModel: string;

  constructor() {
    this.apiKey = process.env.ANTHROPIC_API_KEY || '';
    this.baseUrl = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1';
    this.defaultModel = process.env.ANTHROPIC_MODEL || 'claude-3-haiku-20240307';
  }

  private toAnthropicMessages(messages: ChatMessage[]) {
    // Anthropic uses separate system and messages arrays
    const systemMessages = messages.filter(m => m.role === 'system');
    const nonSystem = messages.filter(m => m.role !== 'system');
    const system = systemMessages.map(m => m.content).join('\n');
    const formatted = nonSystem.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
    return { system, formatted };
  }

  async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
    const model = options?.model || this.defaultModel;
    const { system, formatted } = this.toAnthropicMessages(messages);
    const res = await fetch(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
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

  async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
    const model = options?.model || this.defaultModel;
    const { system, formatted } = this.toAnthropicMessages(messages);
    const res = await fetch(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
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

  async embed(input: string | string[], _options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
    // Anthropic doesn't expose embeddings in general availability at time of writing.
    // Fallback to OpenAI embeddings if configured, else throw.
    const openaiKey = process.env.OPENAI_API_KEY;
    if (openaiKey) {
      const openai = new OpenAIAdapter();
      return openai.embed(input);
    }
    throw new Error('Embeddings are not supported for Anthropic without OpenAI fallback');
  }
}

function resolveAdapter(): AIProviderAdapter {
  const provider = (process.env.AI_PROVIDER || 'openai').toLowerCase();
  if (provider === 'anthropic') return new AnthropicAdapter();
  return new OpenAIAdapter();
}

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
}

import { RAG_SYSTEM_PROMPT } from '../prompts/ragPrompts';
import { SIMPLE_CHAT_SYSTEM_PROMPT } from '../prompts/chatPrompts';
import { callWithRetry } from '../utils/llmClient';
import logger from '../utils/logger';

function buildRagMessages(
  userInput: string, 
  ctx?: RagContext,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
): ChatMessage[] {
  const system = ctx?.systemPrompt || RAG_SYSTEM_PROMPT;
  
  const contextBlock = (ctx?.retrievedContexts || [])
    .map((c, i) => {
      // Build enhanced context with document metadata
      const docInfo = [];
      if (c.original_file_name) docInfo.push(`Document: ${c.original_file_name}`);
      if (c.page_number) docInfo.push(`Page: ${c.page_number}`);
      if (c.section_title) docInfo.push(`Section: ${c.section_title}`);
      if (c.doc_id) docInfo.push(`Doc ID: ${c.doc_id}`);
      
      const docInfoStr = docInfo.length > 0 ? ` (${docInfo.join(', ')})` : '';
      const s3Info = c.s3_url ? `\n📄 Full Document: ${c.s3_url}` : '';
      
      return `[#${i + 1} score=${c.score ?? ''} id=${c.id}${docInfoStr}]\n${c.text}${s3Info}`;
    })
    .join('\n\n');
    
  const userWithContext = contextBlock
    ? `Context:\n${contextBlock}\n\nUser Question:\n${userInput}`
    : userInput;
  
  // Build messages array with conversation history
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
  ];
  
  // Add conversation history as separate messages if available
  // Limit to last 20 messages (10 user + 10 assistant pairs) to avoid token limits
  if (conversationHistory && conversationHistory.length > 0) {
    const recentHistory = conversationHistory.slice(-20);
    for (const msg of recentHistory) {
      messages.push({
        role: msg.type === 'user' ? 'user' : 'assistant',
        content: msg.content
      });
    }
  }
  
  // Add the current user message with RAG context
  messages.push({ role: 'user', content: userWithContext });
    
  return messages;
}

class AIService implements AIProviderAdapter {
  private adapter: AIProviderAdapter;

  constructor() {
    this.adapter = resolveAdapter();
  }

  async chat(messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatResponse> {
    logger.info('💬 Calling adapter.chat with:', {
      messageCount: messages.length,
      options,
      adapterType: this.adapter.constructor.name
    });
    
    try {
      const response = await this.adapter.chat(messages, options);
      logger.info('✅ Adapter.chat successful:', {
        responseLength: response.text.length,
        model: response.model,
        hasUsage: !!response.usage
      });
      return response;
    } catch (error) {
      logger.error('❌ Adapter.chat failed:', error);
      throw error;
    }
  }

  async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
    return this.adapter.chatStream(messages, options);
  }

  async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
    const inputs = Array.isArray(input) ? input : [input];
    logger.info('🧠 AI Service embed called:', {
      inputCount: inputs.length,
      inputLengths: inputs.map(i => i.length),
      totalCharacters: inputs.reduce((sum, i) => sum + i.length, 0),
      options,
      adapterType: this.adapter.constructor.name
    });
    
    try {
      const result = await this.adapter.embed(input, options);
      const results = Array.isArray(result) ? result : [result];
      
      logger.info('✅ AI Service embed successful:', {
        resultCount: results.length,
        vectorDimensions: results[0]?.dimensions || results[0]?.vector?.length || 0,
        model: results[0]?.model,
        allVectorsValid: results.every(r => Array.isArray(r.vector) && r.vector.length > 0)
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

  // High-level helpers for RAG flows
  async chatWithRag(
    userInput: string, 
    rag: RagContext, 
    options?: ChatRequestOptions,
    conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
  ): Promise<ChatResponse> {
    logger.info('🔧 Building RAG messages...');
    const messages = buildRagMessages(userInput, rag, conversationHistory);
    logger.info('📋 RAG messages built:', {
      messageCount: messages.length,
      systemPrompt: messages[0]?.content?.substring(0, 200) + '...',
      lastMessageLength: messages[messages.length - 1]?.content?.length || 0,
      hasContext: rag.retrievedContexts && rag.retrievedContexts.length > 0,
      hasHistory: conversationHistory && conversationHistory.length > 0,
      historyLength: conversationHistory?.length || 0
    });
    
    logger.info('🚀 Calling LLM adapter...');
    const response = await this.chat(messages, options);
    logger.info('✅ LLM adapter response received');
    return response;
  }

  // RAG with function calling support
  async chatWithRagAndFunctions(
    userInput: string, 
    rag: RagContext, 
    options?: ChatRequestOptions & { functions?: any[]; functionCall?: string },
    conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
    noRelevantDocsFunction?: any
  ): Promise<ChatResponse & { functionCalled?: { name: string; arguments: any } }> {
    logger.info('🔧 Building RAG messages with function calling...');
    const messages = buildRagMessages(userInput, rag, conversationHistory);
    
    // Add function definitions to the request
    const requestOptions: any = { ...options };
    if (options?.functions) {
      requestOptions.tools = options.functions.map((f: any) => ({
        type: 'function',
        function: f.function
      }));
    }

    // Call the adapter with function calling support
    const response = await this.chat(messages, requestOptions);
    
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

  async streamWithRag(userInput: string, rag: RagContext, options?: ChatRequestOptions): Promise<Readable> {
    const messages = buildRagMessages(userInput, rag);
    return this.chatStream(messages, options);
  }


  // Translation methods
  async translateText(text: string, options: {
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
      adapterType: this.adapter.constructor.name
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

      const response = await this.chat(messages, {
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

  async detectLanguage(text: string): Promise<{
    language: string;
    confidence: number;
    alternatives?: Array<{ language: string; confidence: number }>;
  }> {
    logger.info('🔍 Starting language detection:', {
      textLength: text.length,
      adapterType: this.adapter.constructor.name
    });

    try {
      const systemPrompt = `You are a language detection expert. Analyze the following text and determine its language.

      Return your response in JSON format with:
      - language: the detected language code (e.g., 'en', 'es', 'fr', 'ko', 'zh')
      - confidence: a number between 0 and 1 indicating your confidence
      - alternatives: an array of other possible languages with their confidence scores

      Example response:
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

      const response = await this.chat(messages, {
        temperature: 0.1,
        maxTokens: 200
      });

      try {
        const result = JSON.parse(response.text);
        logger.info('✅ Language detection successful:', result);
        return result;
      } catch (parseError) {
        // Fallback if JSON parsing fails
        logger.warn('Failed to parse language detection response, using fallback');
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

  // Simple chat without RAG or OpenSearch (for web search mode)
  async simpleChat(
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

      const response = await this.adapter.chat(messages, chatOptions);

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

  // RAG with automatic context retrieval from OpenSearch
  async chatWithSearch(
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
        () => this.embed(effectiveQuery),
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
      console.log(`🔍 OpenSearch Query: "${effectiveQuery}"`);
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
      searchResultsForSources = [...displayResults];
      llmContextChunkIds = llmResults.map(result => result.chunk_id);
      
      // Log retrieval stats: OpenSearch results vs LLM input
      console.log(`📊 RAG Stats: OpenSearch=${searchResults.length} chunks → LLM=${llmResults.length} chunks`);

      logger.info('🔢 Result limits applied:', {
        requestedSearchLimit: searchLimit,
        llmLimit,
        displayLimit,
        totalRetrieved: searchResults.length,
        llmResultCount: llmResults.length,
        displayResultCount: displayResults.length,
        llmChunkSample: llmContextChunkIds.slice(0, 5)
      });

      const documentMatchesMap = new Map<string, {
        doc_id?: string;
        original_file_name?: string;
        s3_url?: string;
        s3_key?: string;
        bestScore: number;
        totalMatches: number;
        pageNumbersSet: Set<number>;
        topSnippets: DocumentSnippet[];
      }>();

      for (const result of displayResults) {
        const docKey = result?.doc_id || result?.s3_key || result?.original_file_name || result?.chunk_id;
        if (!docKey) continue;

        const entry = documentMatchesMap.get(docKey) ?? {
          doc_id: result.doc_id,
          original_file_name: result.original_file_name,
          s3_url: result.s3_url,
          s3_key: result.s3_key,
          bestScore: typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : 0,
          totalMatches: 0,
          pageNumbersSet: new Set<number>(),
          topSnippets: [] as DocumentSnippet[]
        };

        entry.totalMatches += 1;

        if (typeof result.score === 'number' && Number.isFinite(result.score) && result.score > entry.bestScore) {
          entry.bestScore = result.score;
        }

        if (result.s3_url && !entry.s3_url) {
          entry.s3_url = result.s3_url;
        }

        if (result.s3_key && !entry.s3_key) {
          entry.s3_key = result.s3_key;
        }

        if (result.page_number !== undefined && result.page_number !== null) {
          entry.pageNumbersSet.add(result.page_number);
        }

        if (entry.topSnippets.length < 3 && typeof result.text === 'string' && result.text.length > 0) {
          entry.topSnippets.push({
            chunk_id: result.chunk_id,
            text: result.text,
            score: result.score,
            page_number: result.page_number,
            section_title: result.section_title,
            clause_number: result.clause_number
          });
        }

        documentMatchesMap.set(docKey, entry);
      }

      documentMatches = Array.from(documentMatchesMap.values())
        .map(entry => ({
          doc_id: entry.doc_id,
          original_file_name: entry.original_file_name,
          s3_url: entry.s3_url,
          s3_key: entry.s3_key,
          bestScore: entry.bestScore,
          totalMatches: entry.totalMatches,
          pageNumbers: Array.from(entry.pageNumbersSet).sort((a, b) => a - b),
          topSnippets: entry.topSnippets
        }))
        .sort((a, b) => (b.bestScore ?? 0) - (a.bestScore ?? 0));

      logger.info('📚 Aggregated document matches:', {
        documentCount: documentMatches.length,
        topDocument: documentMatches[0] || null
      });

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

      // Transform top-N results (LLM limit) to RAG context format with enhanced source information
      retrievedContexts = llmResults.map(result => ({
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
          searchResultsForSources = [...allChunks.slice(0, displayLimit)];
          llmContextChunkIds = allChunks.slice(0, llmLimit).map((r: any) => r.chunk_id);
          
          // Transform to retrieved contexts
          retrievedContexts = allChunks.slice(0, llmLimit).map((result: any) => ({
            id: result.chunk_id,
            text: result.text,
            score: result.score || 1.0,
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
    const response = shouldProvideFunction 
      ? await this.chatWithRagAndFunctions(userInput, ragContext, functionCallingOptions, conversationHistory, noRelevantDocsFunction)
      : await this.chatWithRag(userInput, ragContext, { ...chatOptions }, conversationHistory); // Use regular RAG without function calling
    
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

    // Add source information to response with presigned URLs
    const { generateSourceS3Url, sanitizeSourceText } = await import('../utils/sourceUtils');
    const sources = await Promise.all(sourcesToUse.map(async (result) => {
      // Log chunks that are missing S3 data
      if (!result.s3_url || !result.s3_key) {
        logger.info(`⚠️ Chunk ${result.chunk_id} is missing S3 data:`, {
          chunk_id: result.chunk_id,
          doc_id: result.doc_id,
          has_s3_url: !!result.s3_url,
          has_s3_key: !!result.s3_key,
          s3_url: result.s3_url,
          s3_key: result.s3_key
        });
      }

      // Generate S3 URL, key, and filename using utility
      const { s3Url, s3Key, originalFileName } = await generateSourceS3Url(
        result.doc_id || '',
        result.s3_key,
        result.original_file_name,
        result.chunk_id,
        result.s3_url // Pass existing s3_url to preserve it
      );

      // Sanitize text using utility
      const sanitizedText = sanitizeSourceText(result.text);

      return {
        chunk_id: result.chunk_id,
        doc_id: result.doc_id,
        original_file_name: originalFileName,
        s3_url: s3Url || result.s3_url, // Use generated URL or fallback to existing
        s3_key: s3Key,
        text: sanitizedText,
        score: result.score,
        page_number: result.page_number,
        section_title: result.section_title,
        clause_number: result.clause_number,
        source_context: result.source_context
      };
    }));

    logger.info('🔍 Sources being added to response:', {
      sourcesCount: sources.length,
      sourcesWithS3Url: sources.filter(s => s.s3_url).length,
      sourcesWithS3Key: sources.filter(s => s.s3_key).length,
      sampleSource: sources[0] ? {
        chunk_id: sources[0].chunk_id,
        s3_url: sources[0].s3_url,
        s3_key: sources[0].s3_key,
        original_file_name: sources[0].original_file_name
      } : null
    });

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
  async chatWithMemory(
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
    const response = await this.chat(messages, {
      model: 'gpt-5-chat-latest',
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

  async streamWithSearch(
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
      const embedding = await this.embed(userInput);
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
    return this.streamWithRag(userInput, ragContext, chatOptions);
  }

  /**
   * Analyze an image using GPT-4o vision
   */
  async analyzeImage(options: ImageAnalysisOptions): Promise<string> {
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
   */
  async chatWithEnhancedRAG(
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
  ): Promise<ChatResponse> {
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

      // Determine retrieval strategy from task plan
      const strategy = taskPlan?.subTasks?.[0]?.searchStrategy || 'contextual';
      const effectiveQuery = searchOptions.querySpec?.query_text || userInput;
      
      // Log the final query used for OpenSearch
      console.log(`🔍 OpenSearch Query: "${effectiveQuery}"`);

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
          () => this.embed(effectiveQuery),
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
      let retrievalResult;
      retrievalStart = Date.now();

      // Override strategy for exact match queries - use simple hybrid search
      if (isExactMatch) {
        logger.info('🎯 Exact match query detected, using simple hybrid search with exact match boosting');
        const { searchChunksHybrid } = await import('./searchService');
        
        retrievalResult = {
          chunks: await searchChunksHybrid(queryVector, effectiveQuery, {
            size: Math.max(searchOptions.maxResults || 50, 100),  // Get more results
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: searchOptions.minScore || 0.6,
            querySpec: searchOptions.querySpec
          }),
          documents: [],
          totalCount: 0,
          searchTime: 0,
          strategy: 'hybrid-exact',
          metadata: {
            exactMatchDetected: true
          }
        };
      } else {
        // Use planned strategy for non-exact queries
        switch (strategy) {
        case 'contextual':
          // Detect relationship queries and retrieve more chunks
          const { isRelationshipQuery: isRelationshipQueryForRetrieval } = await import('../utils/queryTypeDetection');
          const isRelationship = isRelationshipQueryForRetrieval(effectiveQuery, searchOptions.querySpec);
          
          retrievalResult = await contextualRetrieve({
            query: effectiveQuery,
            querySpec: searchOptions.querySpec,
            taskPlan: taskPlan,
            strategy: 'contextual',
            maxResults: isRelationship 
              ? Math.max(searchOptions.maxResults || 100, 100)  // Get more for relationship queries
              : (searchOptions.maxResults || 50),
            rerank: true,
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: isRelationship 
              ? (searchOptions.minScore || 0.3)  // Lower minScore for relationship queries
              : searchOptions.minScore
          });
          break;

        case 'multi-query':
          retrievalResult = await multiQueryRetrieve(effectiveQuery, {
            query: effectiveQuery,
            taskPlan: taskPlan,
            numVariations: 3,
            maxResults: Math.max(searchOptions.maxResults || 50, 100),  // Get more results
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: searchOptions.minScore
          });
          break;

        case 'recursive':
          if (taskPlan) {
            retrievalResult = await recursiveRetrieve(taskPlan, {
              taskPlan: taskPlan,
              tenantId: searchOptions.tenantId,
              docId: searchOptions.docId,
              maxResults: Math.max(searchOptions.maxResults || 50, 100),  // Get more results
              minScore: searchOptions.minScore
            });
          } else {
            // Fallback to contextual
            retrievalResult = await contextualRetrieve({
              query: effectiveQuery,
              querySpec: searchOptions.querySpec,
              strategy: 'contextual',
              maxResults: Math.max(searchOptions.maxResults || 50, 100),  // Get more results
              tenantId: searchOptions.tenantId,
              docId: searchOptions.docId,
              minScore: searchOptions.minScore
            });
          }
          break;

        default:
          // Fallback to contextual
          retrievalResult = await contextualRetrieve({
            query: effectiveQuery,
            querySpec: searchOptions.querySpec,
            taskPlan: taskPlan,
            strategy: 'contextual',
            maxResults: Math.max(searchOptions.maxResults || 50, 100),  // Get more results
            tenantId: searchOptions.tenantId,
            docId: searchOptions.docId,
            minScore: searchOptions.minScore
          });
        }
      }

      const retrievalLatency = Date.now() - retrievalStart;

      // Rerank results if enabled (skip for exact match queries to preserve exact matches)
      let finalChunks = retrievalResult.chunks;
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
        const maxDynamicLimit = searchOptions.maxDynamicLimit || searchOptions.llmLimit || 50;
        
        if (useDynamicLimit) {
          // Rerank all chunks and filter by score threshold
          finalChunks = await rerankResults(
            effectiveQuery,
            retrievalResult.chunks,
            {
              returnAll: true,
              minScore: rerankerMinScore,
              maxLimit: maxDynamicLimit
            }
          );
          
          // FALLBACK: If too few chunks passed threshold, include more
          // For relationship queries, be more lenient
          const minChunksThreshold = isRelationship ? 10 : 5;
          if (finalChunks.length < minChunksThreshold && retrievalResult.chunks.length > 0) {
            logger.warn('⚠️ Too few chunks passed reranker threshold, using fallback', {
              qualifiedChunks: finalChunks.length,
              minRequired: minChunksThreshold,
              totalRetrieved: retrievalResult.chunks.length,
              isRelationshipQuery: isRelationship
            });
            
            // Include top chunks even if below threshold, but prioritize those that passed
            const chunksNotIncluded = retrievalResult.chunks
              .filter(c => !finalChunks.some(fc => fc.chunk_id === c.chunk_id));
            
            // Add top chunks that didn't pass threshold
            const chunksToAdd = chunksNotIncluded.slice(0, Math.max(minChunksThreshold, maxDynamicLimit - finalChunks.length));
            finalChunks = [...finalChunks, ...chunksToAdd];
            
            logger.info('🔄 Fallback applied:', {
              originalQualified: finalChunks.length - chunksToAdd.length,
              fallbackAdded: chunksToAdd.length,
              finalCount: finalChunks.length,
              avgScore: finalChunks.length > 0 
                ? finalChunks.reduce((sum, c) => sum + (c.score || 0), 0) / finalChunks.length 
                : 0
            });
          }
          
          logger.info('🎯 Dynamic filtering enabled:', {
            isRelationshipQuery: isRelationship,
            rerankerMinScore,
            maxDynamicLimit,
            qualifiedChunks: finalChunks.length,
            totalRetrieved: retrievalResult.chunks.length
          });
        } else {
          // Fallback to fixed limit
          finalChunks = await rerankResults(
            effectiveQuery,
            retrievalResult.chunks,
            searchOptions.llmLimit || 20
          );
        }
        
        const rerankingLatency = Date.now() - rerankingStart;
        logger.info('✅ Reranking complete:', { 
          latency: rerankingLatency, 
          results: finalChunks.length,
          method: useDynamicLimit ? 'dynamic' : 'fixed',
          isRelationshipQuery: isRelationship
        });
      } else if (isExactMatch) {
        logger.info('⏭️ Skipping reranking for exact match query to preserve exact matches');
        // Still limit results - use default of 20 if not specified
        finalChunks = retrievalResult.chunks.slice(0, searchOptions.llmLimit || 20);
      }

      // Apply context window management
      const model = chatOptions?.model || process.env.OPENAI_MODEL || 'gpt-5-latest';
      const { selectedChunks, truncated } = selectChunksForLLM(
        finalChunks,
        model,
        userInput,
        searchOptions.conversationHistory
      );

      // Log retrieval stats: OpenSearch results vs LLM input
      console.log(`📊 RAG Stats: OpenSearch=${retrievalResult.chunks.length} chunks → LLM=${selectedChunks.length} chunks`);

      if (truncated) {
        logger.warn('⚠️ Context window truncated, using large document handling');
        const largeDocResult = await handleLargeDocumentSet(finalChunks, model, userInput);
        // Use summarized context
        selectedChunks.length = 0;
        selectedChunks.push({
          chunk_id: 'summarized',
          doc_id: 'multiple',
          text: largeDocResult.context,
          score: 0.8
        } as any);
      }

      // Build RAG context
      const retrievedContexts = selectedChunks.map((chunk, index) => ({
        id: chunk.chunk_id || `chunk-${index}`,
        text: chunk.text || '',
        score: chunk.score,
        metadata: {
          doc_id: chunk.doc_id,
          original_file_name: chunk.original_file_name,
          page_number: chunk.page_number,
          section_title: chunk.section_title
        }
      }));

      const ragContext: RagContext = {
        systemPrompt: RAG_SYSTEM_PROMPT,
        retrievedContexts
      };

      // Generate response
      generationStart = Date.now();
      const response = await this.chatWithRag(
        userInput,
        ragContext,
        chatOptions,
        searchOptions.conversationHistory
      );
      const generationLatency = Date.now() - generationStart;
      const totalLatency = Date.now() - startTime;

      // Calculate metrics
      const tokensUsed = response.usage?.totalTokens || 0;
      const costEstimate = calculateCostEstimate(tokensUsed, model);
      const retrievalQuality = finalChunks.length > 0
        ? finalChunks.reduce((sum, c) => sum + (c.score || 0), 0) / finalChunks.length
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

      // Build document matches from finalChunks (not just retrievalResult.documents)
      // This ensures all qualifying documents are included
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
      
      for (const chunk of finalChunks) {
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
      
      const documentMatches: DocumentMatch[] = Array.from(docMap.values()).map(doc => ({
        doc_id: doc.doc_id,
        original_file_name: doc.original_file_name,
        s3_url: doc.s3_url,
        s3_key: doc.s3_key,
        bestScore: doc.bestScore,
        totalMatches: doc.totalMatches,
        pageNumbers: Array.from(doc.pageNumbers).sort((a, b) => a - b),
        topSnippets: doc.topSnippets
      }));

      // Build sources from ALL finalChunks (not just selectedChunks for LLM)
      // This ensures all qualifying documents are shown in frontend
      const sources = finalChunks.map(chunk => ({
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
      }));
      
      logger.info('📊 Sources built for frontend:', {
        totalSources: sources.length,
        uniqueDocuments: documentMatches.length,
        selectedForLLM: selectedChunks.length,
        note: 'All qualifying chunks included in sources for frontend display'
      });

      return {
        ...response,
        sources,
        documentMatches,
        llmContextChunkIds: selectedChunks.map(c => c.chunk_id || '')
      };
    } catch (error) {
      logger.error('❌ Enhanced RAG failed:', error);
      // Fallback to standard RAG
      return this.chatWithSearch(userInput, searchOptions, chatOptions, searchOptions.querySpec);
    }
  }

}

// Singleton export for global use
export const aiService = new AIService();

export default aiService;


