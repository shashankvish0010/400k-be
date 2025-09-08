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
