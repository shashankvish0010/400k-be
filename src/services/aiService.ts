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
    text: string;
    score: number;
    page_number?: number;
    section_title?: string;
    clause_number?: string;
    source_context?: string;
  }>;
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
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options?.temperature ?? 0.2,
        max_tokens: options?.maxTokens ?? 1024,
      }),
    });
    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`OpenAI chat failed: ${res.status} ${errorText}`);
    }
    const json: any = await res.json();
    const choice = json.choices?.[0];
    return {
      text: choice?.message?.content ?? '',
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
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options?.temperature ?? 0.2,
        max_tokens: options?.maxTokens ?? 1024,
        stream: true,
      }),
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
  retrievedContexts?: Array<{ id: string; text: string; score?: number; metadata?: Record<string, any> }>;
}

function buildRagMessages(userInput: string, ctx?: RagContext): ChatMessage[] {
  const system = ctx?.systemPrompt
    || 'You are a helpful legal assistant. Cite sources when available.';
  const contextBlock = (ctx?.retrievedContexts || [])
    .map((c, i) => `[#${i + 1} score=${c.score ?? ''} id=${c.id}]\n${c.text}`)
    .join('\n\n');
  const userWithContext = contextBlock
    ? `Context:\n${contextBlock}\n\nUser Question:\n${userInput}`
    : userInput;
  return [
    { role: 'system', content: system },
    { role: 'user', content: userWithContext },
  ];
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
  async chatWithRag(userInput: string, rag: RagContext, options?: ChatRequestOptions): Promise<ChatResponse> {
    console.log('🔧 Building RAG messages...');
    const messages = buildRagMessages(userInput, rag);
    console.log('📋 RAG messages built:', {
      messageCount: messages.length,
      systemPrompt: messages[0]?.content?.substring(0, 200) + '...',
      userMessageLength: messages[1]?.content?.length || 0,
      hasContext: rag.retrievedContexts && rag.retrievedContexts.length > 0
    });
    
    console.log('🚀 Calling LLM adapter...');
    const response = await this.chat(messages, options);
    console.log('✅ LLM adapter response received');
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

      const response = await this.chat(messages, {
        model: options.model,
        temperature: 0.1, // Low temperature for consistent translation
        maxTokens: Math.max(1024, text.length * 2) // Ensure enough tokens for translation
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

  // RAG with automatic context retrieval from OpenSearch
  async chatWithSearch(
    userInput: string, 
    searchOptions: {
      tenantId?: string;
      docId?: string;
      maxResults?: number;
      minScore?: number;
      searchType?: 'vector' | 'text' | 'hybrid';
    } = {},
    chatOptions?: ChatRequestOptions
  ): Promise<ChatResponse> {
    console.log('🤖 Starting chatWithSearch:', {
      userInput: userInput.substring(0, 100) + '...',
      searchOptions,
      timestamp: new Date().toISOString()
    });

    // Import search functions dynamically to avoid circular dependencies
    const { searchChunksByVector, searchChunksByText, searchChunksHybrid } = await import('./searchService');
    
    let retrievedContexts: Array<{ id: string; text: string; score?: number; metadata?: Record<string, any> }> = [];
    let searchResults: any[] = [];

    try {
      console.log('🧠 Generating embedding for user input...');
      // Generate embedding for the user input
      const embedding = await this.embed(userInput);
      const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
      console.log('✅ Embedding generated:', {
        vectorLength: queryVector.length,
        model: Array.isArray(embedding) ? embedding[0].model : embedding.model
      });

      // OpenSearch indices should exist - if they don't, it's a configuration error
      console.log('🔍 Proceeding with OpenSearch search (indices should already exist)');

      console.log('🔍 Searching OpenSearch with type:', searchOptions.searchType || 'hybrid');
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

      console.log('📊 OpenSearch search results:', {
        resultCount: searchResults.length,
        results: searchResults.map(r => ({
          chunk_id: r.chunk_id,
          doc_id: r.doc_id,
          score: r.score,
          textLength: r.text.length,
          textPreview: r.text.substring(0, 100) + '...'
        }))
      });

      // Transform search results to RAG context format with enhanced source information
      retrievedContexts = searchResults.map(result => ({
        id: result.chunk_id,
        text: result.text,
        score: result.score,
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
    }

    // Build RAG context
    const ragContext: RagContext = {
      systemPrompt: 'You are a helpful legal assistant. Use the provided context to answer questions accurately. Always cite the source document and page numbers when available. If the context doesn\'t contain enough information to answer the question, say so clearly.',
      retrievedContexts
    };

    console.log('🎯 Calling LLM with RAG context...');
    // Generate response with RAG
    const response = await this.chatWithRag(userInput, ragContext, chatOptions);
    
    console.log('✅ LLM response generated:', {
      responseLength: response.text.length,
      model: response.model,
      usage: response.usage,
      responsePreview: response.text.substring(0, 200) + '...'
    });

    // Add source information to response
    const responseWithSources: ChatResponse = {
      ...response,
      sources: searchResults.map(result => ({
        chunk_id: result.chunk_id,
        doc_id: result.doc_id,
        original_file_name: result.original_file_name,
        text: result.text,
        score: result.score,
        page_number: result.page_number,
        section_title: result.section_title,
        clause_number: result.clause_number,
        source_context: result.source_context
      }))
    };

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
      systemPrompt: 'You are a helpful legal assistant. Use the provided context to answer questions accurately. Always cite the source document and page numbers when available. If the context doesn\'t contain enough information to answer the question, say so clearly.',
      retrievedContexts
    };

    // Generate streaming response with RAG
    return this.streamWithRag(userInput, ragContext, chatOptions);
  }

}

// Singleton export for global use
export const aiService = new AIService();

export default aiService;


