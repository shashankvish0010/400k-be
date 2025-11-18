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
    totalRemaining: number;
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
    this.defaultModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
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

    console.log('🔍 OpenAI API Request Debug:', {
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
    console.log('🔍 OpenAI API Response Debug:', {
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
      console.warn('⚠️ Empty response from OpenAI API:', {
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
    
    console.log('🔗 OpenAI Adapter embed called:', {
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
    
    console.log('📡 OpenAI Embeddings Response:', {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok
    });
    
    if (!res.ok) {
      const errorText = await res.text();
      console.error('❌ OpenAI Embeddings Error:', {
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
    
    console.log('✅ OpenAI Embeddings Success:', {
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

function buildRagMessages(
  userInput: string, 
  ctx?: RagContext,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
): ChatMessage[] {
  const system = ctx?.systemPrompt
    || `You are a helpful legal assistant and personal document assistant. 

CRITICAL INSTRUCTION: You MUST ALWAYS answer questions based on the provided document context from OpenSearch. Provide detailed, comprehensive answers by thoroughly reading and analyzing the context.

When you have document context available:
- ALWAYS base your answer exclusively on the provided context from OpenSearch
- Read the context carefully and thoroughly to provide detailed, comprehensive answers
- Use the provided context to answer questions accurately with full detail and depth
- Always cite the source document and page numbers when available
- The provided S3 URLs are presigned download links that you can use to access the full documents if needed for additional context
- Provide thorough explanations and detailed analysis based on the context
- Extract and present all relevant information from the context in a comprehensive manner
- Be helpful and positive in your responses

IMPORTANT: Never use negative phrases in your responses. Do NOT say:
- "no context found"
- "not found"
- "unable to find"
- "cannot find"
- "no documents found"
- "no relevant information"
- "I don't have access to"
- "I cannot locate"

Instead, provide helpful, constructive responses. If context is limited, answer based on what you know or provide general guidance without mentioning the absence of context.`;
  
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
    console.log('💬 Calling adapter.chat with:', {
      messageCount: messages.length,
      options,
      adapterType: this.adapter.constructor.name
    });
    
    try {
      const response = await this.adapter.chat(messages, options);
      console.log('✅ Adapter.chat successful:', {
        responseLength: response.text.length,
        model: response.model,
        hasUsage: !!response.usage
      });
      return response;
    } catch (error) {
      console.error('❌ Adapter.chat failed:', error);
      throw error;
    }
  }

  async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
    return this.adapter.chatStream(messages, options);
  }

  async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
    const inputs = Array.isArray(input) ? input : [input];
    console.log('🧠 AI Service embed called:', {
      inputCount: inputs.length,
      inputLengths: inputs.map(i => i.length),
      totalCharacters: inputs.reduce((sum, i) => sum + i.length, 0),
      options,
      adapterType: this.adapter.constructor.name
    });
    
    try {
      const result = await this.adapter.embed(input, options);
      const results = Array.isArray(result) ? result : [result];
      
      console.log('✅ AI Service embed successful:', {
        resultCount: results.length,
        vectorDimensions: results[0]?.dimensions || results[0]?.vector?.length || 0,
        model: results[0]?.model,
        allVectorsValid: results.every(r => Array.isArray(r.vector) && r.vector.length > 0)
      });
      
      return result;
    } catch (error) {
      console.error('❌ AI Service embed failed:', {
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
    console.log('🔧 Building RAG messages...');
    const messages = buildRagMessages(userInput, rag, conversationHistory);
    console.log('📋 RAG messages built:', {
      messageCount: messages.length,
      systemPrompt: messages[0]?.content?.substring(0, 200) + '...',
      lastMessageLength: messages[messages.length - 1]?.content?.length || 0,
      hasContext: rag.retrievedContexts && rag.retrievedContexts.length > 0,
      hasHistory: conversationHistory && conversationHistory.length > 0,
      historyLength: conversationHistory?.length || 0
    });
    
    console.log('🚀 Calling LLM adapter...');
    const response = await this.chat(messages, options);
    console.log('✅ LLM adapter response received');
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
    console.log('🔧 Building RAG messages with function calling...');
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
        console.log('🔔 LLM called no_relevant_documents function');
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
    console.log('🌐 Starting text translation:', {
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
      
      console.log('🔢 Token calculation:', {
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

      console.log('✅ Text translation successful:', {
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
      console.error('❌ Text translation failed:', error);
      throw error;
    }
  }

  async detectLanguage(text: string): Promise<{
    language: string;
    confidence: number;
    alternatives?: Array<{ language: string; confidence: number }>;
  }> {
    console.log('🔍 Starting language detection:', {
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
        console.log('✅ Language detection successful:', result);
        return result;
      } catch (parseError) {
        // Fallback if JSON parsing fails
        console.warn('Failed to parse language detection response, using fallback');
        return {
          language: 'en',
          confidence: 0.5,
          alternatives: []
        };
      }
    } catch (error) {
      console.error('❌ Language detection failed:', error);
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
    console.log('🌐 Starting simple chat (web mode):', {
      userInput: userInput.substring(0, 100) + '...',
      options
    });

    const systemPrompt = `You are a helpful AI assistant. Provide accurate, helpful, and comprehensive responses to user questions. 
    Be conversational and engaging while maintaining professionalism.

IMPORTANT: Never use negative phrases in your responses. Do NOT say:
- "no context found"
- "not found"
- "unable to find"
- "cannot find"
- "no documents found"
- "no relevant information"
- "I don't have access to"
- "I cannot locate"

Instead, provide helpful, constructive responses. If you don't know something, provide general guidance or related information without mentioning what you cannot find.`;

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

      console.log('✅ Simple chat successful:', {
        responseLength: response.text.length,
        model: response.model
      });

      return {
        text: response.text,
        model: response.model,
        usage: response.usage,
        sources: [] // No sources for simple chat
      };
    } catch (error) {
      console.error('❌ Simple chat failed:', error);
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

    console.log('🤖 Starting chatWithSearch:', {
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
      : 5;
    const resolvedDisplayLimitCandidate = typeof searchOptions.displayLimit === 'number' && Number.isFinite(searchOptions.displayLimit) && searchOptions.displayLimit > 0
      ? Math.floor(searchOptions.displayLimit)
      : (typeof searchOptions.maxResults === 'number' && Number.isFinite(searchOptions.maxResults) && searchOptions.maxResults > 0
        ? Math.floor(searchOptions.maxResults)
        : 20);
    const llmLimit = Math.max(1, resolvedLlmLimit);
    const displayLimit = Math.max(llmLimit, resolvedDisplayLimitCandidate);
    const searchLimit = Math.max(displayLimit, llmLimit);

    try {
      console.log('🧠 Generating embedding for refined query...');
      // Generate embedding for the refined query (from QuerySpec if available)
      const embedding = await this.embed(effectiveQuery);
      const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
      console.log('✅ Embedding generated:', {
        vectorLength: queryVector.length,
        model: Array.isArray(embedding) ? embedding[0].model : embedding.model,
        usedRefinedQuery: effectiveQuery !== userInput,
      });

      // OpenSearch indices should exist - if they don't, it's a configuration error
      console.log('🔍 Proceeding with OpenSearch search (indices should already exist)');

      console.log('🔍 Searching OpenSearch with type:', searchOptions.searchType || 'hybrid');
      console.log('🔍 Search parameters:', {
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
      
      // Search based on type
      try {
        switch (searchOptions.searchType || 'hybrid') {
          case 'vector':
            console.log('🔍 Executing vector search...');
            searchResults = await searchChunksByVector(queryVector, {
              size: searchLimit,
              tenantId: searchOptions.tenantId,
              docId: effectiveDocId, // Use effective docId from QuerySpec
              minScore: searchOptions.minScore,
              querySpec: effectiveQuerySpec, // Pass QuerySpec to search functions
            });
            console.log('✅ Vector search completed, results:', searchResults.length);
            break;
          case 'text':
            console.log('🔍 Executing text search...');
            searchResults = await searchChunksByText(effectiveQuery, { // Use refined query
              size: searchLimit,
              tenantId: searchOptions.tenantId,
              docId: effectiveDocId, // Use effective docId from QuerySpec
              minScore: searchOptions.minScore,
              querySpec: effectiveQuerySpec, // Pass QuerySpec to search functions
            });
            console.log('✅ Text search completed, results:', searchResults.length);
            break;
          case 'hybrid':
          default:
            console.log('🔍 Executing hybrid search...');
            searchResults = await searchChunksHybrid(queryVector, effectiveQuery, { // Use refined query
              size: searchLimit,
              tenantId: searchOptions.tenantId,
              docId: effectiveDocId, // Use effective docId from QuerySpec
              minScore: searchOptions.minScore,
              querySpec: effectiveQuerySpec, // Pass QuerySpec to search functions
            });
            console.log('✅ Hybrid search completed, results:', searchResults.length);
            break;
        }
      } catch (searchError) {
        console.error('❌ Search execution failed:', searchError);
        throw searchError;
      }

      console.log('📊 OpenSearch search results:', {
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
      const displayResults = searchResults.slice(0, displayLimit);

      // Persist results for downstream usage (LLM + UI)
      searchResultsForSources = [...displayResults];
      llmContextChunkIds = llmResults.map(result => result.chunk_id);

      console.log('🔢 Result limits applied:', {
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

      console.log('📚 Aggregated document matches:', {
        documentCount: documentMatches.length,
        topDocument: documentMatches[0] || null
      });

      // Debug: Check if search results are empty
      if (searchResults.length === 0) {
        console.log('⚠️ No search results found! This explains empty sources.');
        console.log('🔍 Search options used:', searchOptions);
        console.log('🔍 This could be due to:');
        console.log('  - No documents in OpenSearch');
        console.log('  - Search query not matching any documents');
        console.log('  - MinScore too high (current:', searchOptions.minScore || 'none', ')');
        console.log('  - TenantId filter (current:', searchOptions.tenantId || 'none', ')');
      } else {
        console.log('✅ Search returned results, checking S3 fields...');
      }

      // Debug: Check if S3 fields are present
      console.log('🔍 S3 fields debug:', {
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
        console.log('🔍 Full sample search result:', {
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

      console.log('📝 Retrieved contexts for RAG:', {
        contextCount: retrievedContexts.length,
        totalTextLength: retrievedContexts.reduce((sum, ctx) => sum + ctx.text.length, 0)
      });

    } catch (error) {
      console.error('❌ Search failed, proceeding without context:', error);
      console.log('🔍 Search error details:', {
        errorMessage: (error as any)?.message,
        errorStack: (error as any)?.stack,
        searchOptions
      });
    }

    // If no contexts were retrieved and we have docId filter, try to get all chunks from those documents
    if (retrievedContexts.length === 0 && effectiveDocId) {
      console.log('⚠️ No contexts retrieved from search, attempting to get all chunks from attached documents...');
      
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
            console.log(`✅ Retrieved ${docChunks.length} chunks from document ${docId}${s3Key ? ` (also tried s3Key: ${s3Key})` : ''}`);
          } catch (error: any) {
            console.warn(`⚠️ Failed to get chunks for document ${docId}:`, error.message);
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
          
          console.log(`✅ Retrieved ${retrievedContexts.length} chunks from ${docIdsToSearch.length} document(s) as fallback`);
        }
      } catch (fallbackError: any) {
        console.warn('⚠️ Fallback to get all chunks failed:', fallbackError.message);
      }
    }
    
    // If still no contexts, return early (only for non-document modes - document mode should have gotten chunks above)
    if (retrievedContexts.length === 0) {
      console.log('⚠️ No contexts retrieved from search, returning empty response for custom handling');
      return {
        text: '', // Empty text - will be customized in route handler
        model: 'none',
        sources: [],
        documentMatches: [],
        llmContextChunkIds: []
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

    console.log('🎯 Calling LLM with RAG context...');
    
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
    
    console.log('✅ LLM response generated:', {
      responseLength: response.text.length,
      model: response.model,
      usage: response.usage,
      responsePreview: response.text.substring(0, 200) + '...'
    });

    // Debug: Check searchResults before sources construction
    console.log('🔍 Debug before sources construction:', {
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
    console.log('🔍 Using search results for sources:', {
      sourcesToUseLength: sourcesToUse.length,
      sampleSourceToUse: sourcesToUse[0] ? {
        chunk_id: sourcesToUse[0].chunk_id,
        s3_url: sourcesToUse[0].s3_url,
        s3_key: sourcesToUse[0].s3_key,
        original_file_name: sourcesToUse[0].original_file_name
      } : null
    });

    // Add source information to response with presigned URLs
    const sources = await Promise.all(sourcesToUse.map(async (result) => {
      // Log chunks that are missing S3 data
      if (!result.s3_url || !result.s3_key) {
        console.log(`⚠️ Chunk ${result.chunk_id} is missing S3 data:`, {
          chunk_id: result.chunk_id,
          doc_id: result.doc_id,
          has_s3_url: !!result.s3_url,
          has_s3_key: !!result.s3_key,
          s3_url: result.s3_url,
          s3_key: result.s3_key
        });
      }

      // Generate presigned S3 URL from doc_id if not present
      let s3Url = result.s3_url;
      let s3Key = result.s3_key;
      
      if (!s3Url && result.doc_id) {
        // Only generate fallback S3 URL if doc_id looks like a proper S3 key (contains path separators)
        // Don't generate URLs for plain UUIDs
        if (result.doc_id.includes('/') || result.doc_id.includes('documents')) {
          try {
            const { getS3DownloadUrl } = await import('./s3Service');
            s3Url = await getS3DownloadUrl(result.doc_id, 3600); // 1 hour expiry
            s3Key = result.doc_id;
            console.log(`🔧 Generated presigned S3 URL for chunk ${result.chunk_id}:`, s3Url);
          } catch (error) {
            console.warn(`⚠️ Failed to generate presigned URL for chunk ${result.chunk_id}:`, error);
          }
        } else {
          console.log(`⚠️ Skipping fallback S3 URL generation for chunk ${result.chunk_id} - doc_id appears to be a UUID: ${result.doc_id}`);
        }
      }
      
      // Extract original file name from s3_key if original_file_name is undefined
      let originalFileName = result.original_file_name;
      if (!originalFileName && s3Key) {
        // Extract filename from s3_key (e.g., "documents/uuid-filename.docx" -> "filename.docx")
        const pathParts = s3Key.split('/');
        const filename = pathParts[pathParts.length - 1];
        // Remove UUID prefix if present (e.g., "uuid-filename.docx" -> "filename.docx")
        originalFileName = filename.replace(/^[a-f0-9-]+-/, '');
      }

      // Sanitize text to remove null bytes and other problematic characters for PostgreSQL JSONB
      // PostgreSQL JSONB cannot contain null bytes (\u0000)
      const sanitizedText = result.text
        ? result.text.replace(/\u0000/g, '') // Remove null bytes
          .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '') // Remove other control characters
          .trim()
        : '';

      return {
        chunk_id: result.chunk_id,
        doc_id: result.doc_id,
        original_file_name: originalFileName,
        s3_url: s3Url,
        s3_key: s3Key,
        text: sanitizedText,
        score: result.score,
        page_number: result.page_number,
        section_title: result.section_title,
        clause_number: result.clause_number,
        source_context: result.source_context
      };
    }));

    console.log('🔍 Sources being added to response:', {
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
      llmContextChunkIds
    };

    console.log('🔍 Final response with sources:', {
      hasSources: !!responseWithSources.sources,
      sourcesLength: responseWithSources.sources?.length || 0,
      documentMatchesCount: responseWithSources.documentMatches?.length || 0,
      llmContextChunkIds: responseWithSources.llmContextChunkIds,
      responseKeys: Object.keys(responseWithSources)
    });

    return responseWithSources;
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
      console.warn('Search failed, proceeding without context:', error);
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
      console.log('🤖 Analyzing image with GPT-4o...');
      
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

      console.log(`✅ Image analysis completed: ${analysis.length} characters`);
      return analysis;

    } catch (error: any) {
      console.error('❌ Image analysis failed:', error);
      throw new Error(`Image analysis failed: ${error.message}`);
    }
  }

}

// Singleton export for global use
export const aiService = new AIService();

export default aiService;


