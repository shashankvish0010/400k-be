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
    if (!res.ok) {
      const errorText = await res.text();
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
    return this.adapter.chat(messages, options);
  }

  async chatStream(messages: ChatMessage[], options?: ChatRequestOptions): Promise<Readable> {
    return this.adapter.chatStream(messages, options);
  }

  async embed(input: string | string[], options?: EmbeddingOptions): Promise<EmbeddingResult | EmbeddingResult[]> {
    return this.adapter.embed(input, options);
  }

  // High-level helpers for RAG flows
  async chatWithRag(userInput: string, rag: RagContext, options?: ChatRequestOptions): Promise<ChatResponse> {
    const messages = buildRagMessages(userInput, rag);
    return this.chat(messages, options);
  }

  async streamWithRag(userInput: string, rag: RagContext, options?: ChatRequestOptions): Promise<Readable> {
    const messages = buildRagMessages(userInput, rag);
    return this.chatStream(messages, options);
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

      // Transform search results to RAG context format
      retrievedContexts = searchResults.map(result => ({
        id: result.chunk_id,
        text: result.text,
        score: result.score,
        metadata: {
          doc_id: result.doc_id,
          page_start: result.page_start,
          page_end: result.page_end,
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

    // Generate response with RAG
    return this.chatWithRag(userInput, ragContext, chatOptions);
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

      // Transform search results to RAG context format
      retrievedContexts = searchResults.map(result => ({
        id: result.chunk_id,
        text: result.text,
        score: result.score,
        metadata: {
          doc_id: result.doc_id,
          page_start: result.page_start,
          page_end: result.page_end,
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


