const BASE_URL = process.env.OPENSEARCH_URL as string;
const USER = process.env.OPENSEARCH_USERNAME as string | undefined;
const PASS = process.env.OPENSEARCH_PASSWORD as string | undefined;

const EMBED_DIM = Number(process.env.EMBEDDING_DIM || 1536);
export const CHUNKS_INDEX = process.env.OS_CHUNKS_INDEX || 'chunks';
export const DOCS_INDEX = process.env.OS_DOCS_INDEX || 'documents';

function authHeaders() {
  if (USER && PASS) {
    const basic = Buffer.from(`${USER}:${PASS}`).toString('base64');
    return { Authorization: `Basic ${basic}` } as Record<string, string>;
  }
  return {};
}

async function request(path: string, init: RequestInit): Promise<any> {
  if (!BASE_URL) throw new Error('OPENSEARCH_URL is not configured');
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers || {}),
      ...authHeaders(),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenSearch ${init.method || 'GET'} ${path} failed: ${res.status} ${text}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

export async function ensureIndices() {
  await ensureChunksIndex();
  await ensureDocsIndex();
}

async function ensureChunksIndex() {
  const mapping = {
    settings: {
      index: {
        number_of_shards: 3,
        number_of_replicas: 1,
        knn: true,
      },
    },
    mappings: {
      properties: {
        chunk_id: { type: 'keyword' },
        doc_id: { type: 'keyword' },
        tenant_id: { type: 'keyword' },
        text: { type: 'text', analyzer: 'standard' },
        page_start: { type: 'integer' },
        page_end: { type: 'integer' },
        model_version: { type: 'keyword' },
        knn_vector: { type: 'knn_vector', dimension: EMBED_DIM },
        created_at: { type: 'date' },
      },
    },
  } as any;
  try {
    await request(`/${CHUNKS_INDEX}`, { method: 'PUT', body: JSON.stringify(mapping) });
  } catch (e: any) {
    if (!String(e.message).includes('resource_already_exists_exception')) throw e;
  }
}

async function ensureDocsIndex() {
  const mapping = {
    settings: { index: { number_of_shards: 3, number_of_replicas: 1 } },
    mappings: {
      properties: {
        doc_id: { type: 'keyword' },
        tenant_id: { type: 'keyword' },
        title: { type: 'text' },
        parties: { type: 'text' },
        doc_type: { type: 'keyword' },
        date: { type: 'date' },
        acl: { type: 'keyword' },
        created_at: { type: 'date' },
        updated_at: { type: 'date' },
      },
    },
  } as any;
  try {
    await request(`/${DOCS_INDEX}`, { method: 'PUT', body: JSON.stringify(mapping) });
  } catch (e: any) {
    if (!String(e.message).includes('resource_already_exists_exception')) throw e;
  }
}

export async function indexChunk(doc: {
  chunk_id: string;
  doc_id: string;
  tenant_id?: string;
  text: string;
  page_start?: number;
  page_end?: number;
  knn_vector: number[];
  model_version?: string;
  created_at?: string;
}) {
  await request(`/${CHUNKS_INDEX}/_doc/${encodeURIComponent(doc.chunk_id)}`, {
    method: 'PUT',
    body: JSON.stringify(doc),
  });
}

// Types for search functionality
export interface SearchOptions {
  size?: number;
  tenantId?: string;
  docId?: string;
  minScore?: number;
  includeMetadata?: boolean;
}

export interface SearchResult {
  chunk_id: string;
  doc_id: string;
  tenant_id?: string;
  text: string;
  page_start?: number;
  page_end?: number;
  model_version?: string;
  created_at?: string;
  score: number;
  metadata?: Record<string, any>;
}

export interface DocumentSearchResult {
  doc_id: string;
  tenant_id?: string;
  title?: string;
  parties?: string;
  doc_type?: string;
  date?: string;
  created_at?: string;
  updated_at?: string;
  score: number;
  metadata?: Record<string, any>;
}

// Vector similarity search using KNN
export async function searchChunksByVector(
  queryVector: number[], 
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const body = {
    size: options.size || 10,
    query: {
      bool: {
        must: [
          {
            knn: {
              knn_vector: {
                vector: queryVector,
                k: options.size || 10
              }
            }
          }
        ],
        filter: [
          ...(options.tenantId ? [{ term: { tenant_id: options.tenantId } }] : []),
          ...(options.docId ? [{ term: { doc_id: options.docId } }] : [])
        ]
      }
    },
    ...(options.minScore ? { min_score: options.minScore } : {})
  };

  const response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return response.hits.hits.map((hit: any) => ({
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    model_version: hit._source.model_version,
    created_at: hit._source.created_at,
    score: hit._score,
    ...(options.includeMetadata && { metadata: hit._source })
  }));
}

// Text-based search using OpenSearch text search
export async function searchChunksByText(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const body = {
    size: options.size || 10,
    query: {
      bool: {
        must: [
          {
            multi_match: {
              query: query,
              fields: ['text^2', 'doc_id^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO'
            }
          }
        ],
        filter: [
          ...(options.tenantId ? [{ term: { tenant_id: options.tenantId } }] : []),
          ...(options.docId ? [{ term: { doc_id: options.docId } }] : [])
        ]
      }
    },
    ...(options.minScore ? { min_score: options.minScore } : {})
  };

  const response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return response.hits.hits.map((hit: any) => ({
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    model_version: hit._source.model_version,
    created_at: hit._source.created_at,
    score: hit._score,
    ...(options.includeMetadata && { metadata: hit._source })
  }));
}

// Hybrid search combining vector and text search
export async function searchChunksHybrid(
  queryVector: number[],
  queryText: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const body = {
    size: options.size || 10,
    query: {
      bool: {
        should: [
          {
            knn: {
              knn_vector: {
                vector: queryVector,
                k: options.size || 10,
                boost: 0.7
              }
            }
          },
          {
            multi_match: {
              query: queryText,
              fields: ['text^2', 'doc_id^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO',
              boost: 0.3
            }
          }
        ],
        filter: [
          ...(options.tenantId ? [{ term: { tenant_id: options.tenantId } }] : []),
          ...(options.docId ? [{ term: { doc_id: options.docId } }] : [])
        ]
      }
    },
    ...(options.minScore ? { min_score: options.minScore } : {})
  };

  const response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return response.hits.hits.map((hit: any) => ({
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    model_version: hit._source.model_version,
    created_at: hit._source.created_at,
    score: hit._score,
    ...(options.includeMetadata && { metadata: hit._source })
  }));
}

// Search documents by metadata
export async function searchDocuments(
  query: string,
  options: SearchOptions = {}
): Promise<DocumentSearchResult[]> {
  const body = {
    size: options.size || 10,
    query: {
      bool: {
        must: [
          {
            multi_match: {
              query: query,
              fields: ['title^3', 'parties^2', 'doc_type^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO'
            }
          }
        ],
        filter: [
          ...(options.tenantId ? [{ term: { tenant_id: options.tenantId } }] : [])
        ]
      }
    },
    ...(options.minScore ? { min_score: options.minScore } : {})
  };

  const response = await request(`/${DOCS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return response.hits.hits.map((hit: any) => ({
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    title: hit._source.title,
    parties: hit._source.parties,
    doc_type: hit._source.doc_type,
    date: hit._source.date,
    created_at: hit._source.created_at,
    updated_at: hit._source.updated_at,
    score: hit._score,
    ...(options.includeMetadata && { metadata: hit._source })
  }));
}

// Get chunks for a specific document
export async function getDocumentChunks(
  docId: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const body = {
    size: options.size || 100,
    query: {
      bool: {
        must: [
          { term: { doc_id: docId } }
        ],
        filter: [
          ...(options.tenantId ? [{ term: { tenant_id: options.tenantId } }] : [])
        ]
      }
    },
    sort: [
      { page_start: { order: 'asc' } },
      { created_at: { order: 'asc' } }
    ]
  };

  const response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return response.hits.hits.map((hit: any) => ({
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    model_version: hit._source.model_version,
    created_at: hit._source.created_at,
    score: hit._score || 1.0,
    ...(options.includeMetadata && { metadata: hit._source })
  }));
}

// Delete chunks for a document
export async function deleteDocumentChunks(docId: string, tenantId?: string): Promise<void> {
  const body = {
    query: {
      bool: {
        must: [
          { term: { doc_id: docId } }
        ],
        ...(tenantId ? {
          filter: [{ term: { tenant_id: tenantId } }]
        } : {})
      }
    }
  };

  await request(`/${CHUNKS_INDEX}/_delete_by_query`, {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

// Get search statistics
export async function getSearchStats(): Promise<{
  totalChunks: number;
  totalDocuments: number;
  indexHealth: string;
}> {
  const [chunksStats, docsStats, health] = await Promise.all([
    request(`/${CHUNKS_INDEX}/_count`, { method: 'GET' }),
    request(`/${DOCS_INDEX}/_count`, { method: 'GET' }),
    request('/_cluster/health', { method: 'GET' })
  ]);

  return {
    totalChunks: chunksStats.count,
    totalDocuments: docsStats.count,
    indexHealth: health.status
  };
}