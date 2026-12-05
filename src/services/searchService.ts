import { generateS3Url } from './s3Service';
import logger from '../utils/logger';
import { getAgent } from '../utils/httpAgent';
import { filterValidDates } from '../utils/dateValidator';
import { detectLanguage, translateQuery } from './multilingualQueryService';
import { extractExactMatches, buildExactMatchBoosts } from '../utils/exactMatchDetection';
import { embed } from './aiService';
// ✅ Import utility function
import { isExhaustiveQuery } from '../utils/querySpecUtils';

const BASE_URL = process.env.OPENSEARCH_URL as string;
const USER = process.env.OPENSEARCH_USERNAME as string | undefined;
const PASS = process.env.OPENSEARCH_PASSWORD as string | undefined;

const EMBED_DIM = Number(process.env.EMBEDDING_DIM || 1536);
export const CHUNKS_INDEX = process.env.OS_CHUNKS_INDEX || 'chunks';
export const DOCS_INDEX = process.env.OS_DOCS_INDEX || 'documents';
export const PAGES_INDEX = process.env.OS_PAGES_INDEX || 'pages';
// Allow field/query-style overrides for compatibility with existing indices
const VECTOR_FIELD = process.env.OS_VECTOR_FIELD || 'embedding';
const TEXT_FIELD = process.env.OS_TEXT_FIELD || 'text';
// 'knn' (default, nested object style) or 'neural' (OpenSearch Neural Search)
const VECTOR_QUERY_STYLE = (process.env.OS_VECTOR_QUERY_STYLE || 'knn').toLowerCase();

function buildVectorClause(queryVector: number[], size: number) {
  const clauseInfo = {
    vectorField: VECTOR_FIELD,
    queryStyle: VECTOR_QUERY_STYLE,
    vectorLength: queryVector.length,
    size: size
  };
  if (VECTOR_QUERY_STYLE === 'neural') {
    // { neural: { [field]: { query_vector, k } } }
    const clause = {
      neural: {
        [VECTOR_FIELD]: {
          query_vector: queryVector,
          k: size
        }
      }
    } as any;
    return clause;
  }
  // Default k-NN plugin nested style
  const clause = {
    knn: {
      [VECTOR_FIELD]: {
        vector: queryVector,
        k: size
      }
    }
  } as any;
  return clause;
}

// Check and fix index mapping if needed
export async function validateAndFixIndexMapping(): Promise<void> {
  try {
    logger.info('🔍 Checking chunks index mapping...');
    logger.info('📋 Requesting mapping for index:', CHUNKS_INDEX);
    const mapping = await request(`/${CHUNKS_INDEX}/_mapping`, { method: 'GET' });

    // console.log('📦 Full mapping response:', JSON.stringify(mapping, null, 2));
    logger.info('📦 Full mapping response:', JSON.stringify(mapping, null, 2));

    const properties = mapping[CHUNKS_INDEX]?.mappings?.properties;
    logger.info('📋 All available fields in index:', Object.keys(properties || {}));

    const vectorField = properties?.[VECTOR_FIELD];

    const mappingInfo = {
      field: VECTOR_FIELD,
      fieldExists: !!vectorField,
      type: vectorField?.type,
      dimension: vectorField?.dimension,
      fullFieldDefinition: vectorField,
      expected: 'embedding',
      expectedType: 'knn_vector',
      expectedDimension: EMBED_DIM,
      allProperties: Object.keys(properties || {})
    };

    // console.log('📋 Current vector field mapping:', JSON.stringify(mappingInfo, null, 2));
    // console.log('📋 Vector field exists?', !!vectorField);
    // console.log('📋 Vector field type:', vectorField?.type);
    // console.log('📋 Vector field dimension:', vectorField?.dimension);
    // console.log('📋 All available fields:', Object.keys(properties || {}));

    logger.info('📋 Current vector field mapping:', mappingInfo);

    if (vectorField?.type !== 'knn_vector' || vectorField?.dimension !== EMBED_DIM) {
      // console.log('❌ Invalid vector field mapping detected. Recreating index...');
      // console.log('   Current:', { type: vectorField?.type, dimension: vectorField?.dimension });
      // console.log('   Expected:', { type: 'knn_vector', dimension: EMBED_DIM });
      logger.info('❌ Invalid vector field mapping detected. Recreating index...');
      logger.info('   Current:', { type: vectorField?.type, dimension: vectorField?.dimension });
      logger.info('   Expected:', { type: 'knn_vector', dimension: EMBED_DIM });
      await recreateChunksIndex();
    } else {
      // Check if index has any documents with embeddings
      try {
        const stats = await request(`/${CHUNKS_INDEX}/_stats`, { method: 'GET' });
        const docCount = stats?.indices?.[CHUNKS_INDEX]?.total?.docs?.count || 0;
        // console.log('📊 Index document count:', docCount);
        logger.info('📊 Index document count:', docCount);

        // Try to refresh the index to ensure ANN is built
        try {
          await request(`/${CHUNKS_INDEX}/_refresh`, { method: 'POST' });
          // console.log('🔄 Index refreshed to ensure ANN is built');
          logger.info('🔄 Index refreshed to ensure ANN is built');
        } catch (refreshError) {
          // console.warn('⚠️ Failed to refresh index:', refreshError);
          logger.warn('⚠️ Failed to refresh index:', refreshError);
        }
      } catch (statsError) {
        // console.warn('⚠️ Failed to get index stats:', statsError);
        logger.warn('⚠️ Failed to get index stats:', statsError);
      }

      // console.log('✅ Vector field mapping is correct');
      logger.info('✅ Vector field mapping is correct');
    }
  } catch (error: any) {
    logger.error('❌ Failed to validate index mapping:', {
      error: error.message,
      stack: error.stack,
      fullError: JSON.stringify(error, null, 2)
    });
    logger.info('🔄 Attempting to recreate chunks index...');
    await recreateChunksIndex();
  }
}

// Recreate chunks index with correct mapping
async function recreateChunksIndex(): Promise<void> {
  try {
    logger.info('🗑️ Deleting existing chunks index...');
    try {
      await request(`/${CHUNKS_INDEX}`, { method: 'DELETE' });
      logger.info('✅ Existing index deleted');
    } catch (deleteError) {
      logger.info('ℹ️ Index may not exist, proceeding with creation');
    }

    // Wait a moment for deletion to propagate
    await new Promise(resolve => setTimeout(resolve, 2000));

    logger.info('🔧 Creating new chunks index with correct mapping...');
    await ensureChunksIndex();

    logger.info('✅ Chunks index recreated successfully');
    logger.info('⚠️ Note: You will need to re-index your documents');

  } catch (error) {
    logger.error('❌ Failed to recreate chunks index:', error);
    throw error;
  }
}

function authHeaders() {
  logger.info('🔐 OpenSearch Auth Debug:', {
    hasUser: !!USER,
    hasPass: !!PASS,
    userLength: USER?.length || 0,
    passLength: PASS?.length || 0
  });

  if (USER && PASS) {
    const basic = Buffer.from(`${USER}:${PASS}`).toString('base64');
    logger.info('🔐 Using Basic Auth for OpenSearch');
    return { Authorization: `Basic ${basic}` } as Record<string, string>;
  }

  logger.info('⚠️ No OpenSearch credentials provided - using anonymous access');
  return {};
}

/**
 * Determine if fuzziness should be used based on query content
 * Don't use fuzziness on identifiers/parties (digits, hyphens, slashes, many uppercase)
 */
function shouldUseFuzziness(queryText: string): boolean {
  if (!queryText || queryText.trim().length === 0) return false;

  // Check for identifier-like patterns
  const hasDigits = /\d/.test(queryText);
  const hasHyphen = /-/.test(queryText);
  const hasSlash = /\//.test(queryText);

  // Count uppercase tokens (many uppercase suggests codes/identifiers)
  const tokens = queryText.trim().split(/\s+/);
  const uppercaseTokens = tokens.filter(t => /^[A-Z]+$/.test(t)).length;
  const hasManyUppercase = uppercaseTokens > 2 || (uppercaseTokens > 0 && tokens.length <= 5);

  // If query looks like identifier/party (has digits, hyphens, slashes, or many uppercase), no fuzziness
  if (hasDigits || hasHyphen || hasSlash || hasManyUppercase) {
    return false;
  }

  // Otherwise, allow fuzziness for topic-ish queries
  return true;
}

/**
 * Sanitize OpenSearch query for logging - removes vector/embedding data but keeps structure
 */
function sanitizeQueryForLogging(query: any): any {
  if (!query || typeof query !== 'object') return query;

  if (Array.isArray(query)) {
    return query.map(item => sanitizeQueryForLogging(item));
  }

  const sanitized: any = {};
  for (const [key, value] of Object.entries(query)) {
    // Remove vector/embedding fields but keep structure
    if (key === 'vector' || key === 'query_vector' || key === 'embedding') {
      if (Array.isArray(value)) {
        sanitized[key] = `[vector array: ${value.length} dimensions]`;
      } else {
        sanitized[key] = '[vector data]';
      }
    } else if (key === 'knn' || key === 'neural') {
      // Keep knn/neural structure but sanitize vector
      sanitized[key] = sanitizeQueryForLogging(value);
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeQueryForLogging(value);
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

async function request(path: string, init: RequestInit): Promise<any> {
  if (!BASE_URL) throw new Error('OPENSEARCH_URL is not configured');

  const authHeadersObj = authHeaders();
  const finalHeaders = {
    'content-type': 'application/json',
    ...(init.headers || {}),
    ...authHeadersObj,
  };

  const fullUrl = `${BASE_URL}${path}`;
  const requestBody = init.body ? (typeof init.body === 'string' ? JSON.parse(init.body) : init.body) : null;

  // Sanitize request body for logging (remove embeddings but keep structure)
  const sanitizedBody = requestBody ? sanitizeQueryForLogging(requestBody) : null;

  logger.info('🌐 OpenSearch Request Debug:', {
    url: fullUrl,
    method: init.method || 'GET',
    hasAuth: !!authHeadersObj.Authorization,
    authHeader: authHeadersObj.Authorization ? 'Basic ***' : 'None',
    baseUrl: BASE_URL,
    path: path,
    ...(sanitizedBody && {
      requestBody: JSON.stringify(sanitizedBody, null, 2),
      requestBodySize: JSON.stringify(requestBody).length,
      sanitizedSize: JSON.stringify(sanitizedBody).length
    })
  });

  // Use HTTP agent with connection pooling for better performance
  const agent = getAgent(fullUrl);

  const res = await fetch(fullUrl, {
    ...init,
    headers: finalHeaders,
    // @ts-ignore - agent is supported in Node.js fetch but not in types
    agent: agent,
  });

  const responseHeaders: Record<string, string> = {};
  try {
    res.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
  } catch {
    // Headers.forEach might not be available in all environments
  }

  logger.info('📡 OpenSearch Response Debug:', {
    status: res.status,
    statusText: res.statusText,
    url: fullUrl,
    ok: res.ok,
    headers: responseHeaders
  });

  if (!res.ok) {
    const text = await res.text();
    let errorBody;
    try {
      errorBody = JSON.parse(text);
    } catch {
      errorBody = text;
    }

    // Sanitize request body for error logging
    const sanitizedRequestBody = requestBody ? sanitizeQueryForLogging(requestBody) : null;

    const errorDetails = {
      status: res.status,
      statusText: res.statusText,
      url: fullUrl,
      errorBody: typeof errorBody === 'string' ? errorBody : JSON.stringify(errorBody, null, 2),
      requestBody: sanitizedRequestBody ? JSON.stringify(sanitizedRequestBody, null, 2) : null,
      requestBodySize: requestBody ? JSON.stringify(requestBody).length : 0,
      sanitizedSize: sanitizedRequestBody ? JSON.stringify(sanitizedRequestBody).length : 0
    };

    // Use console.log to ensure visibility
    // console.error('❌ OpenSearch Error Response:', JSON.stringify(errorDetails, null, 2));
    // console.error('❌ OpenSearch Error Status:', res.status, res.statusText);
    // console.error('❌ OpenSearch Error URL:', fullUrl);
    // console.error('❌ OpenSearch Error Body:', typeof errorBody === 'string' ? errorBody : JSON.stringify(errorBody, null, 2));
    // if (requestBody) {
    //   console.error('❌ OpenSearch Request Body:', JSON.stringify(requestBody, null, 2));
    // }

    logger.error('❌ OpenSearch Error Response:', errorDetails);
    throw new Error(`OpenSearch ${init.method || 'GET'} ${path} failed: ${res.status} ${text}`);
  }
  if (res.status === 204) return null;
  const responseData = await res.json();

  // Log response for search queries
  if (path.includes('_search')) {
    logger.info('📊 OpenSearch Search Response:', {
      totalHits: responseData.hits?.total?.value || responseData.hits?.total || 0,
      hitsReturned: responseData.hits?.hits?.length || 0,
      took: responseData.took,
      timedOut: responseData.timed_out
    });
  }

  return responseData;
}

// This function should only be called during initial setup/deployment
// Not during runtime search operations
export async function ensureIndices() {
  logger.info('🔧 Creating OpenSearch indices (initial setup only)...');
  await ensureChunksIndex();
  await ensureDocsIndex();
  logger.info('✅ OpenSearch indices created');
}

// Note: Index existence checks removed - indices should be created during deployment
// If indices don't exist, it's a configuration error that should be fixed properly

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
        page_id: { type: 'keyword' }, // Link to parent page object
        tenant_id: { type: 'keyword' },
        original_file_name: { type: 'keyword' },
        s3_url: { type: 'keyword' },
        s3_key: { type: 'keyword' },
        text: { type: 'text', analyzer: 'standard' },
        page_start: { type: 'integer' },
        page_end: { type: 'integer' },
        page_number: { type: 'integer' },
        section_title: { type: 'text', analyzer: 'standard' },
        clause_number: { type: 'keyword' },
        legal_tag: { type: 'keyword' }, // e.g., 'Defined Term', 'Termination'
        source_context: { type: 'text', analyzer: 'standard' },
        start_index: { type: 'integer' },
        end_index: { type: 'integer' },
        model_version: { type: 'keyword' },
        embedding: { type: 'knn_vector', dimension: EMBED_DIM },
        created_at: { type: 'date' },
        // ACL / Tenant Fields
        user_access_list: { type: 'keyword' },
        // Phase 2: Relationship Triplets
        relationships: {
          type: 'nested',
          properties: {
            subject: { type: 'keyword' },
            predicate: { type: 'keyword' },
            object: { type: 'keyword' }
          }
        },
        citations: { type: 'keyword' },
        sequence_number: { type: 'long' },
        // Entity fields duplicated from page for convenience
        judiciary: { type: 'keyword' },
        parties: { type: 'keyword' },
        dates: { type: 'keyword' },
        jurisdictions: { type: 'keyword' },
        case_names: { type: 'text' },
        topics: { type: 'keyword' },
        case_numbers: { type: 'keyword' },
        language: { type: 'keyword' },
        events: { type: 'keyword' },
        incidents: { type: 'keyword' },
        people_involved: { type: 'keyword' },
        emails_involved: { type: 'keyword' },
      },
    },
  } as any;
  try {
    logger.info('🔧 Creating chunks index...');
    await request(`/${CHUNKS_INDEX}`, { method: 'PUT', body: JSON.stringify(mapping) });
    logger.info('✅ Chunks index created successfully');
  } catch (e: any) {
    if (String(e.message).includes('resource_already_exists_exception')) {
      logger.info('ℹ️ Chunks index already exists, skipping creation');
    } else {
      logger.error('❌ Failed to create chunks index:', e);
      throw e;
    }
  }
}

async function ensurePagesIndex() {
  const mapping = {
    settings: { index: { number_of_shards: 3, number_of_replicas: 1 } },
    mappings: {
      properties: {
        page_id: { type: 'keyword' },
        doc_id: { type: 'keyword' },
        tenant_id: { type: 'keyword' },
        page_number: { type: 'integer' },
        summary: { type: 'text' },
        events: { type: 'keyword' },
        incidents: { type: 'keyword' },
        people_involved: { type: 'keyword' },
        emails_involved: { type: 'keyword' },
        locations: { type: 'keyword' },
        judiciary: { type: 'keyword' },
        parties: { type: 'keyword' },
        dates: { type: 'keyword' },
        jurisdictions: { type: 'keyword' },
        topics: { type: 'keyword' },
        created_at: { type: 'date' },
        // ACL / Tenant Fields
        user_access_list: { type: 'keyword' },
        // Phase 2: Relationship Triplets
        relationships: {
          type: 'nested',
          properties: {
            subject: { type: 'keyword' },
            predicate: { type: 'keyword' },
            object: { type: 'keyword' }
          }
        },
      },
    },
  } as any;
  try {
    logger.info('🔧 Creating pages index...');
    await request(`/${PAGES_INDEX}`, { method: 'PUT', body: JSON.stringify(mapping) });
    logger.info('✅ Pages index created successfully');
  } catch (e: any) {
    if (String(e.message).includes('resource_already_exists_exception')) {
      logger.info('ℹ️ Pages index already exists, skipping creation');
    } else {
      logger.error('❌ Failed to create pages index:', e);
      throw e;
    }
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
        // Global Entity Registry (Normalized)
        people_involved: { type: 'keyword' },
        global_events: { type: 'keyword' },
        global_incidents: { type: 'keyword' },
        emails_involved: { type: 'keyword' },
        jurisdictions: { type: 'keyword' },
        judiciary: { type: 'keyword' },
        // ACL / Tenant Fields
        user_access_list: { type: 'keyword' },
        // Phase 2: Relationship Triplets
        relationships: {
          type: 'nested',
          properties: {
            subject: { type: 'keyword' },
            predicate: { type: 'keyword' },
            object: { type: 'keyword' }
          }
        },
      },
    },
  } as any;
  try {
    logger.info('🔧 Creating documents index...');
    await request(`/${DOCS_INDEX}`, { method: 'PUT', body: JSON.stringify(mapping) });
    logger.info('✅ Documents index created successfully');
  } catch (e: any) {
    if (String(e.message).includes('resource_already_exists_exception')) {
      logger.info('ℹ️ Documents index already exists, skipping creation');
    } else {
      logger.error('❌ Failed to create documents index:', e);
      throw e;
    }
  }
}

export async function indexChunk(doc: {
  chunk_id: string;
  doc_id: string;
  page_id?: string;
  tenant_id?: string;
  original_file_name?: string;
  s3_url?: string;
  s3_key?: string;
  text: string;
  page_start?: number;
  page_end?: number;
  page_number?: number;
  section_title?: string;
  clause_number?: string;
  source_context?: string;
  start_index?: number;
  end_index?: number;
  embedding?: number[];
  model_version?: string;
  created_at?: string;
  // Discovery Layer Entities
  judiciary?: string[];
  parties?: string[];
  dates?: string[];
  jurisdictions?: string[];
  case_names?: string[];
  topics?: string[];
  case_numbers?: string[];
  language?: string[];
  events?: string[];
  incidents?: string[];
  people_involved?: string[];
  emails_involved?: string[];
  // ACL / Tenant Fields
  user_access_list?: string[];
  // Phase 2: Relationship Triplets
  relationships?: Array<{ subject: string; predicate: string; object: string }>;
  citations?: string[];
  sequence_number?: number;
}, chunksIndex?: string) {
  const targetIndex = chunksIndex || CHUNKS_INDEX;
  logger.info('📝 Indexing chunk to OpenSearch:', {
    chunk_id: doc.chunk_id,
    doc_id: doc.doc_id,
    text_length: doc.text.length,
    vector_length: doc.embedding?.length || 0,
    model_version: doc.model_version,
    page_start: doc.page_start,
    page_end: doc.page_end,
    created_at: doc.created_at,
    index: targetIndex
  });

  try {
    // Validate dates before indexing to prevent OpenSearch errors
    const docToIndex = { ...doc };
    if (docToIndex.dates && Array.isArray(docToIndex.dates)) {
      docToIndex.dates = filterValidDates(docToIndex.dates);
      if (docToIndex.dates.length === 0) {
        delete docToIndex.dates; // Remove empty array
      }
    }

    const response = await request(`/${targetIndex}/_doc/${encodeURIComponent(doc.chunk_id)}`, {
      method: 'PUT',
      body: JSON.stringify(docToIndex),
    });

    logger.info('✅ Chunk indexed successfully:', {
      chunk_id: doc.chunk_id,
      doc_id: doc.doc_id,
      response: response,
      hasEmbedding: !!doc.embedding,
      embeddingLength: doc.embedding?.length || 0,
      index: targetIndex
    });

    // Refresh the index to ensure the embedding field is built for ANN search
    // This is important for knn_vector fields to be searchable
    if (doc.embedding && doc.embedding.length > 0) {
      try {
        await request(`/${targetIndex}/_refresh`, { method: 'POST' });
        logger.info('🔄 Index refreshed after indexing chunk with embedding');
      } catch (refreshError) {
        logger.warn('⚠️ Failed to refresh index after indexing:', refreshError);
        // Don't throw - indexing was successful, refresh is just optimization
      }
    }

    return response;
  } catch (error) {
    logger.error('❌ Failed to index chunk:', {
      chunk_id: doc.chunk_id,
      doc_id: doc.doc_id,
      index: targetIndex,
      error: error
    });
    throw error;
  }
}

export async function indexPage(page: {
  page_id: string;
  doc_id: string;
  tenant_id?: string;
  page_number: number;
  summary?: string;
  events?: string[];
  incidents?: string[];
  people_involved?: string[];
  emails_involved?: string[];
  locations?: string[];
  judiciary?: string[];
  parties?: string[];
  dates?: string[];
  jurisdictions?: string[];
  topics?: string[];
  created_at?: string;
  // ACL / Tenant Fields
  user_access_list?: string[];
  // Phase 2: Relationship Triplets
  relationships?: Array<{ subject: string; predicate: string; object: string }>;
  // Phase 3: Citation Engine
  citations?: string[];
  // Phase 4: Temporal Ordering
  sequence_number?: number;
}) {
  logger.info('📝 Indexing page to OpenSearch:', {
    page_id: page.page_id,
    doc_id: page.doc_id,
    page_number: page.page_number
  });

  try {
    const response = await request(`/${PAGES_INDEX}/_doc/${encodeURIComponent(page.page_id)}`, {
      method: 'PUT',
      body: JSON.stringify(page),
    });
    return response;
  } catch (error) {
    logger.error('❌ Failed to index page:', error);
    throw error;
  }
}

export async function indexDocument(doc: {
  doc_id: string;
  tenant_id?: string;
  title: string;
  doc_type?: string;
  date?: string;
  acl?: string[];
  created_at?: string;
  updated_at?: string;
  // Global registries
  people_involved?: string[];
  global_events?: string[];
  global_incidents?: string[];
  emails_involved?: string[];
  jurisdictions?: string[];
  judiciary?: string[];
  // ACL / Tenant Fields
  user_access_list?: string[];
  // Phase 2: Relationship Triplets
  relationships?: Array<{ subject: string; predicate: string; object: string }>;
  // Phase 3: Citation Engine
  citations?: string[];
}) {
  logger.info('📝 Indexing document metadata to OpenSearch:', {
    doc_id: doc.doc_id,
    title: doc.title
  });

  try {
    const response = await request(`/${DOCS_INDEX}/_doc/${encodeURIComponent(doc.doc_id)}`, {
      method: 'PUT',
      body: JSON.stringify(doc),
    });
    return response;
  } catch (error) {
    logger.error('❌ Failed to index document:', error);
    throw error;
  }
}

export async function saveHierarchical(data: {
  doc: {
    doc_id: string;
    tenant_id?: string;
    title: string;
    doc_type?: string;
    date?: string;
    acl?: string[];
    people_involved?: string[];
    global_events?: string[];
    global_incidents?: string[];
    emails_involved?: string[];
    jurisdictions?: string[];
    judiciary?: string[];
  };
  pages: Array<{
    page_id: string;
    page_number: number;
    summary?: string;
    events?: string[];
    incidents?: string[];
    people_involved?: string[];
    emails_involved?: string[];
    text: string;
  }>;
}) {
  const { doc, pages } = data;
  const now = new Date().toISOString();

  // 1. Index Document Metadata
  await indexDocument({
    ...doc,
    created_at: now,
    updated_at: now
  });

  // 2. Index Pages
  for (const page of pages) {
    await indexPage({
      ...page,
      doc_id: doc.doc_id,
      tenant_id: doc.tenant_id,
      created_at: now
    });
    // Fragments/Chunks are usually indexed by the worker after embedding
  }
}

// Search functionality
export interface SearchOptions {
  size?: number;
  tenantId?: string;
  userId?: string; // Current user ID for ACL check
  userAccessList?: string[]; // Groups/teams for ACL check
  docId?: string;
  minScore?: number;
  includeMetadata?: boolean;
  querySpec?: import('../types/queryTransformation').QuerySpec;
  chunksIndex?: string; // Optional: override default chunks index for role-based routing
}

/**
 * Build filters from QuerySpec for OpenSearch queries
 * Applies date range, document type, and party filters
 */
function buildQuerySpecFilters(querySpec?: import('../types/queryTransformation').QuerySpec): any[] {
  const filters: any[] = [];

  if (!querySpec) {
    return filters;
  }

  // Date range filter
  // Use OpenSearch script query to filter by dates keyword array
  // since dates is a keyword array and can't use range queries directly
  if (querySpec.date_range) {
    const dateRange = querySpec.date_range;
    let minDate: string | null = null;
    let maxDate: string | null = null;

    // Handle specific dates (from_date, to_date)
    if (dateRange.from_date || dateRange.to_date) {
      if (dateRange.from_date) {
        minDate = dateRange.from_date;
      }
      if (dateRange.to_date) {
        maxDate = dateRange.to_date;
      }
    } else if (dateRange.from_year || dateRange.to_year) {
      // Handle year ranges
      if (dateRange.from_year) {
        minDate = `${dateRange.from_year}-01-01`;
      }
      if (dateRange.to_year) {
        maxDate = `${dateRange.to_year}-12-31`;
      }
    }

    if (minDate || maxDate) {
      const scriptParams: any = {};
      if (minDate) scriptParams.minDate = minDate;
      if (maxDate) scriptParams.maxDate = maxDate;

      const scriptSource = `
        if (!doc.containsKey('dates') || doc['dates'].size() == 0) {
          return false;
        }
        for (int i = 0; i < doc['dates'].size(); i++) {
          def dateValue = doc['dates'][i];
          if (dateValue == null) {
            continue;
          }
          String date = dateValue.toString();
          if (date.length() == 0) {
            continue;
          }
          // Dates are ISO format YYYY-MM-DD, string comparison works
          ${minDate ? `if (date.compareTo(params.minDate) < 0) { continue; }` : ''}
          ${maxDate ? `if (date.compareTo(params.maxDate) > 0) { continue; }` : ''}
          return true; // Found at least one date in range
        }
        return false; // No dates in range
      `;

      filters.push({
        script: {
          script: {
            source: scriptSource,
            lang: 'painless',
            params: scriptParams
          }
        }
      });
    }
  }

  // Party filter - use flexible matching strategies
  // Limit parties to prevent clause overflow (3 clauses per party = 300 max parties)
  if (querySpec.parties && querySpec.parties.length > 0) {
    // Calculate max parties: 3 clauses per party, so max 300 parties = 900 clauses (safe under 1024)
    const maxPartiesForClauses = 300;
    const maxPartiesForTerms = 1000; // terms query can handle more

    if (querySpec.parties.length > maxPartiesForTerms) {
      // Too many parties - use simple terms query
      const parties = querySpec.parties.slice(0, maxPartiesForTerms);
      logger.warn(`⚠️ Too many parties (${querySpec.parties.length}), using terms query with ${parties.length} parties`);
      // Search in parties field
      filters.push({
        terms: {
          parties: parties
        }
      });
      // Also search in text field
      filters.push({
        multi_match: {
          query: parties.join(' '),
          fields: ['text^2'],
          type: 'phrase',
          operator: 'or'
        }
      });
    } else if (querySpec.parties.length > maxPartiesForClauses) {
      // Medium number - use terms query (more efficient than individual clauses)
      const parties = querySpec.parties.slice(0, maxPartiesForTerms);
      logger.warn(`⚠️ Many parties (${querySpec.parties.length}), using terms query with ${parties.length} parties to prevent clause overflow`);
      // Search in parties field
      filters.push({
        terms: {
          parties: parties
        }
      });
      // Also search in text field
      filters.push({
        multi_match: {
          query: parties.join(' '),
          fields: ['text^2'],
          type: 'phrase',
          operator: 'or'
        }
      });
    } else {
      // Small number - use flexible matching with individual clauses
      // Search in both parties field AND text field to catch mentions not in parties field
      const parties = querySpec.parties.slice(0, maxPartiesForClauses);
      const partyClauses = parties.flatMap(party => [
        {
          match_phrase_prefix: {
            parties: {
              query: party,
              max_expansions: 10
            }
          }
        },
        {
          wildcard: {
            parties: `*${party}*`
          }
        },
        {
          match: {
            parties: {
              query: party,
              fuzziness: 'AUTO',
              operator: 'or'
            }
          }
        },
        // Also search in text field
        {
          match_phrase: {
            text: party
          }
        },
        {
          match: {
            text: {
              query: party,
              fuzziness: 'AUTO',
              operator: 'or'
            }
          }
        }
      ]);

      // Check if total clauses would exceed limit
      const totalClauses = partyClauses.length;
      if (totalClauses > MAX_OPENSEARCH_CLAUSES) {
        logger.warn(`⚠️ Party clauses (${totalClauses}) would exceed limit, using terms query instead`);
        // Use both terms and multi_match for text field
        filters.push({
          terms: {
            parties: parties
          }
        });
        filters.push({
          multi_match: {
            query: parties.join(' '),
            fields: ['text^2'],
            type: 'phrase',
            operator: 'or'
          }
        });
      } else {
        filters.push({
          bool: {
            should: partyClauses,
            minimum_should_match: 1
          }
        });
      }
    }
  }

  // Entity co-occurrence filter for relationship queries
  if (querySpec.mustHaveEntities && querySpec.mustHaveEntities.length >= 2) {
    // Create must clauses for entity co-occurrence
    const entityMustClauses = querySpec.mustHaveEntities.map(entity => ({
      match_phrase: {
        text: entity
      }
    }));

    filters.push({
      bool: {
        must: entityMustClauses,
        should: [
          { match: { text: 'contact' } },
          { match: { text: 'communication' } },
          { match: { text: 'involvement' } },
          { match: { text: 'agreement' } },
          { match: { text: 'dealings' } },
          { match: { text: 'relationship' } }
        ]
      }
    });
  }

  // Document type filter
  // Note: doc_type might not be in chunks index, so we filter post-search if needed
  // But we can try to filter by text content or metadata if available
  if (querySpec.filters?.doc_types && querySpec.filters.doc_types.length > 0) {
    // For now, we'll filter post-search since doc_type might not be in chunks
    // This will be handled in the search functions after getting results
  }

  // Handle excluded document types (from filter refinements)
  if ((querySpec.filters as any)?.excluded_types && (querySpec.filters as any).excluded_types.length > 0) {
    // We'll filter these out post-search since doc_type might not be in chunks index
    // This will be handled in the search functions after getting results
  }

  // ✅ Page Number Filter
  if (querySpec.page_number) {
    filters.push({
      term: {
        page_number: querySpec.page_number
      }
    });
  }

  // ✅ Geographic filter for customer location
  // Filters documents based on customer address/location mentioned in text
  if (querySpec.additionalFilters?.geographic) {
    const geo = querySpec.additionalFilters.geographic;

    // Define terms to match for each geography
    const geoTerms: Record<string, string[]> = {
      'Korea': ['KOREA', 'Korea', 'korea', 'Seoul', 'Busan', 'Incheon', 'Daegu', 'Gwangju', 'Daejeon', 'Ulsan', 'Gyeonggi', '한국', '대한민국', 'KR', 'ROK'],
      'China': ['CHINA', 'China', 'china', 'Beijing', 'Shanghai', 'Guangzhou', 'Shenzhen', 'Chengdu', 'Hangzhou', '中国', 'CN', 'PRC'],
      'USA': ['USA', 'U.S.A', 'United States', 'UNITED STATES', 'US', 'U.S.', 'America', 'California', 'Texas', 'New York', 'Florida', 'Illinois'],
      'Japan': ['JAPAN', 'Japan', 'japan', 'Tokyo', 'Osaka', 'Kyoto', 'Nagoya', 'Yokohama', '日本', 'JP'],
      'Germany': ['GERMANY', 'Germany', 'germany', 'Berlin', 'Munich', 'Hamburg', 'Frankfurt', 'DE'],
      'France': ['FRANCE', 'France', 'france', 'Paris', 'Lyon', 'Marseille', 'FR']
    };

    const terms = geoTerms[geo];
    if (terms && terms.length > 0) {
      // Create match_phrase queries for each term
      const geoMatchClauses = terms.map(term => ({
        match_phrase: { text: term }
      }));

      // Add as a should clause (at least one term must match)
      filters.push({
        bool: {
          should: geoMatchClauses,
          minimum_should_match: 1
        }
      });

      logger.info(`🌍 Added geographic filter to OpenSearch: ${geo} (${terms.length} terms)`);
    } else {
      logger.warn(`⚠️ No geographic terms defined for: ${geo}`);
    }
  }

  // ✅ Discovery Layer Filters
  if (querySpec.events && querySpec.events.length > 0) {
    const events = (querySpec.events as string[]).slice(0, 50); // Hard cap for safety
    filters.push({
      terms: {
        events: events
      }
    });
  }

  if (querySpec.incidents && querySpec.incidents.length > 0) {
    const incidents = (querySpec.incidents as string[]).slice(0, 50);
    filters.push({
      terms: {
        incidents: incidents
      }
    });
  }

  if (querySpec.people_involved && querySpec.people_involved.length > 0) {
    const people = (querySpec.people_involved as string[]).slice(0, 50);
    filters.push({
      terms: {
        people_involved: people
      }
    });
  }

  if (querySpec.emails_involved && querySpec.emails_involved.length > 0) {
    const emails = (querySpec.emails_involved as string[]).slice(0, 50);
    filters.push({
      terms: {
        emails_involved: emails
      }
    });
  }

  // ✅ ACL / Tenant Filters from QuerySpec
  if (querySpec.tenant_id) {
    filters.push({
      term: {
        tenant_id: querySpec.tenant_id
      }
    });
  }

  if (querySpec.user_access_list && querySpec.user_access_list.length > 0) {
    filters.push({
      terms: {
        user_access_list: querySpec.user_access_list
      }
    });
  }

  // ✅ Temporal Filters for sequence_number
  if ((querySpec.filters as any)?.before_sequence_number) {
    filters.push({ range: { sequence_number: { lt: (querySpec.filters as any).before_sequence_number } } });
  }
  if ((querySpec.filters as any)?.after_sequence_number) {
    filters.push({ range: { sequence_number: { gt: (querySpec.filters as any).after_sequence_number } } });
  }

  return filters;
}

/**
 * Filter results by document dates from dates field (post-search)
 * Since dates is a keyword array, we filter after getting results
 */
function filterByDocumentDates(
  results: SearchResult[],
  dateRange?: { from_date?: string; to_date?: string; from_year?: number; to_year?: number }
): SearchResult[] {
  if (!dateRange || results.length === 0) {
    return results;
  }

  // Determine the date threshold
  let minDate: string | null = null;
  let maxDate: string | null = null;

  if (dateRange.from_date) {
    minDate = dateRange.from_date;
  } else if (dateRange.from_year) {
    minDate = `${dateRange.from_year}-01-01`;
  }

  if (dateRange.to_date) {
    maxDate = dateRange.to_date;
  } else if (dateRange.to_year) {
    maxDate = `${dateRange.to_year}-12-31`;
  }

  if (!minDate && !maxDate) {
    return results;
  }

  return results.filter((result: any) => {
    // Check dates field (array of date strings)
    if (result.dates && Array.isArray(result.dates)) {
      return result.dates.some((dateStr: string) => {
        try {
          const date = new Date(dateStr);
          if (isNaN(date.getTime())) return false;

          const dateISO = date.toISOString().split('T')[0]; // YYYY-MM-DD

          if (minDate && dateISO < minDate) return false;
          if (maxDate && dateISO > maxDate) return false;

          return true;
        } catch {
          return false;
        }
      });
    }

    // If no dates field, include the result (don't filter out)
    // This allows results that match created_at but don't have document dates
    return true;
  });
}

export interface SearchResult {
  _id?: string; // OpenSearch document ID (primary key for deduplication)
  chunk_id: string;
  doc_id: string;
  tenant_id?: string;
  original_file_name?: string;
  s3_url?: string;
  s3_key?: string;
  text: string;
  page_start?: number;
  page_end?: number;
  page_number?: number;
  section_title?: string;
  clause_number?: string;
  source_context?: string;
  start_index?: number;
  end_index?: number;
  model_version?: string;
  created_at?: string;
  score: number;
  metadata?: Record<string, any>;
  // Entity fields
  judiciary?: string[];
  parties?: string[];
  dates?: string[];
  jurisdictions?: string[];
  case_names?: string[];
  topics?: string[];
  case_numbers?: string[];
  language?: string[];
  events?: string[];
  incidents?: string[];
  people_involved?: string[];
  emails_involved?: string[];
  citations?: string[];
  sequence_number?: number;
  // Phase 6 reconstruction flags
  _reconstructed?: boolean;
  _segmentCount?: number;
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
  try {
    // Apply docId filter from QuerySpec if available
    const effectiveDocId = options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 0
      ? options.querySpec.doc_refs[0]
      : options.docId;

    // Build filters array
    const filters: any[] = [];
    // 1. Tenant Filter (Mandatory)
    const tenantId = options.tenantId || options.querySpec?.tenant_id;
    if (tenantId) {
      filters.push({ term: { tenant_id: tenantId } });
    }

    // 2. ACL Filter (Mandatory if provided)
    const userAccessList = options.userAccessList || options.querySpec?.user_access_list;
    if (userAccessList && userAccessList.length > 0) {
      filters.push({ terms: { user_access_list: userAccessList } });
    }

    if (effectiveDocId) {
      // If QuerySpec has multiple doc_refs, use terms query for multiple docs
      if (options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 1) {
        filters.push({ terms: { doc_id: options.querySpec.doc_refs } });
      } else {
        filters.push({ term: { doc_id: effectiveDocId } });
      }
    }

    const vectorClause = buildVectorClause(queryVector, options.size || 10);
    const body = {
      size: options.size || 10,
      // ✅ _source exclusion: prevents OS from returning fat/noisy fields.
      // embedding alone is ~6 KB per chunk × 1,500 chunks = ~9 MB payload per query.
      _source: {
        excludes: ['embedding', 's3_url', 'model_version', 'start_index', 'end_index']
      },
      query: {
        bool: {
          must: [vectorClause],
          filter: filters
        }
      },
      ...(options.minScore ? { min_score: options.minScore } : {})
    };

    const targetIndex = options.chunksIndex || CHUNKS_INDEX;
    // console.log('🔍 Vector search request body:', JSON.stringify(body, null, 2));
    const searchDetails = {
      index: targetIndex,
      vectorField: VECTOR_FIELD,
      vectorLength: queryVector.length,
      size: options.size || 10,
      filters: filters.length,
      hasMinScore: !!options.minScore
    };
    // console.log('🔍 Vector search details:', JSON.stringify(searchDetails, null, 2));
    logger.info('🔍 Vector search request body:', JSON.stringify(body, null, 2));
    logger.info('🔍 Vector search details:', searchDetails);

    const response = await request(`/${targetIndex}/_search`, {
      method: 'POST',
      body: JSON.stringify(body)
    });

    logger.info('✅ Vector search successful:', {
      totalHits: response.hits?.total?.value || response.hits?.total || 0,
      hitsReturned: response.hits?.hits?.length || 0
    });

    let results = response.hits.hits.map((hit: any) => ({
      _id: hit._id, // OpenSearch document ID for deduplication
      chunk_id: hit._source.chunk_id,
      doc_id: hit._source.doc_id,
      tenant_id: hit._source.tenant_id,
      original_file_name: hit._source.original_file_name,
      // s3_url excluded (huge expiring pre-signed URL — regenerated from s3_key server-side)
      // s3_key kept: needed by documentRoutes to generate fresh signed URLs for PDF viewing
      s3_key: hit._source.s3_key,
      text: hit._source.text,
      page_start: hit._source.page_start,
      page_end: hit._source.page_end,
      page_number: hit._source.page_number,
      section_title: hit._source.section_title,
      clause_number: hit._source.clause_number,
      source_context: hit._source.source_context,
      // start_index, end_index, model_version excluded from _source
      created_at: hit._source.created_at,
      score: hit._score,
      // ✅ Entity fields — essential for Markdown header, ACE matching, Jina enrichment
      judiciary: hit._source.judiciary,
      parties: hit._source.parties,
      dates: hit._source.dates,
      jurisdictions: hit._source.jurisdictions,
      case_names: hit._source.case_names,
      topics: hit._source.topics,
      case_numbers: hit._source.case_numbers,
      language: hit._source.language,
      ...(options.includeMetadata && { metadata: hit._source })
    }));

    // Apply document type filter post-search (since doc_type might not be in chunks index)
    if (options.querySpec?.filters?.doc_types && options.querySpec.filters.doc_types.length > 0) {
      const allowedDocTypes = options.querySpec.filters.doc_types.map(t => t.toLowerCase());
      results = results.filter((result: any) => {
        // Check if filename or text contains document type keywords
        const fileName = (result.original_file_name || '').toLowerCase();
        const text = (result.text || '').toLowerCase();

        return allowedDocTypes.some(docType => {
          const keywords: Record<string, string[]> = {
            'invoice': ['invoice', 'inv-', 'inv_'],
            'shipping_document': ['shipping', 'shipment', 'delivery', 'packing list', 'bill of lading'],
            'purchase_order': ['purchase order', 'po-', 'po_', 'p.o.'],
            'receipt': ['receipt', 'rec-', 'rec_'],
            'bill': ['bill', 'billing'],
            'statement': ['statement', 'stmt'],
            'report': ['report', 'rpt'],
            'memo': ['memo', 'memorandum'],
            'letter': ['letter'],
            'email': ['email', 'e-mail'],
            'contract': ['contract', 'agreement'],
            'agreement': ['agreement', 'contract'],
            'order': ['order', 'court order'],
            'judgment': ['judgment', 'judgement'],
            'case_law': ['case', 'law', 'legal'],
          };

          const typeKeywords = keywords[docType] || [docType];
          return typeKeywords.some(keyword => fileName.includes(keyword) || text.includes(keyword));
        });
      });
    }

    return results;
  } catch (error: any) {
    const errorMsg = error.message || String(error);
    const errorDetails = {
      errorMessage: errorMsg,
      errorType: error.constructor?.name,
      errorStack: error.stack,
      fullError: JSON.stringify(error, Object.getOwnPropertyNames(error), 2),
      vectorField: VECTOR_FIELD,
      index: CHUNKS_INDEX
    };

    // Use console.log to ensure visibility
    // console.error('❌ Vector search error details:', JSON.stringify(errorDetails, null, 2));
    // console.error('❌ Vector search error message:', errorMsg);
    // console.error('❌ Vector search error type:', error.constructor?.name);
    // console.error('❌ Vector search full error:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
    // console.error('❌ Vector field being used:', VECTOR_FIELD);
    // console.error('❌ Index being used:', CHUNKS_INDEX);

    logger.error('❌ Vector search error details:', errorDetails);

    if (errorMsg.includes('not knn_vector type') ||
      errorMsg.includes('embedding') ||
      errorMsg.includes('field') ||
      errorMsg.includes('mapping') ||
      errorMsg.includes('Unknown key')) {
      // console.log('🔧 Vector field mapping issue detected, attempting to fix...');
      logger.info('🔧 Vector field mapping issue detected, attempting to fix...');
      await validateAndFixIndexMapping();
      throw new Error('Index mapping was fixed. Please retry your search after re-indexing documents.');
    }
    throw error;
  }
}

// Text-based search using OpenSearch text search
export async function searchChunksByText(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  // Collect all doc IDs to search - use all doc_refs if available
  const docIdsToSearch: string[] = [];
  if (options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 0) {
    docIdsToSearch.push(...options.querySpec.doc_refs);
  } else if (options.docId) {
    docIdsToSearch.push(options.docId);
  }

  // Build filters array
  const filters: any[] = [];

  // 1. Tenant Filter (Mandatory)
  const tenantId = options.tenantId || options.querySpec?.tenant_id;
  if (tenantId) {
    filters.push({ term: { tenant_id: tenantId } });
  }

  // 2. ACL Filter (Mandatory if ual provided)
  const userAccessList = options.userAccessList || options.querySpec?.user_access_list;
  if (userAccessList && userAccessList.length > 0) {
    filters.push({ terms: { user_access_list: userAccessList } });
  }

  if (docIdsToSearch.length > 0) {
    if (docIdsToSearch.length > 1) {
      filters.push({ terms: { doc_id: docIdsToSearch } });
    } else {
      filters.push({ term: { doc_id: docIdsToSearch[0] } });
    }
  }

  // Add QuerySpec filters (date range, parties, etc.)
  const querySpecFilters = buildQuerySpecFilters(options.querySpec);
  filters.push(...querySpecFilters);

  // Use "should" instead of "must" so we can return all chunks even if query doesn't match
  // This ensures we get all attached documents' chunks regardless of search match
  const body = {
    size: options.size || 1000,  // Increase size to get all chunks
    // ✅ _source exclusion: skip fat fields not needed post-retrieval
    _source: {
      excludes: ['embedding', 's3_url', 's3_key', 'model_version', 'start_index', 'end_index']
    },
    query: {
      bool: {
        should: [
          {
            multi_match: {
              query: query,
              fields: ['text^2', 'doc_id^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO'
            }
          }
        ],
        filter: filters,
        minimum_should_match: 0  // Don't require a match - return all filtered chunks
      }
    }
    // Remove min_score - we want all chunks from attached documents
  };

  const targetIndex = options.chunksIndex || CHUNKS_INDEX;
  const response = await request(`/${targetIndex}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  // Filter by file extension if specified in QuerySpec
  let results = response.hits.hits.map((hit: any) => ({
    _id: hit._id, // OpenSearch document ID for deduplication
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    original_file_name: hit._source.original_file_name,
    // s3_url excluded (huge expiring pre-signed URL — regenerated from s3_key server-side)
    // s3_key kept: needed by documentRoutes to generate fresh signed URLs for PDF viewing
    s3_key: hit._source.s3_key,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    page_number: hit._source.page_number,
    section_title: hit._source.section_title,
    clause_number: hit._source.clause_number,
    source_context: hit._source.source_context,
    // start_index, end_index, model_version excluded from _source
    created_at: hit._source.created_at,
    score: hit._score || 1.0,  // Default score if no match
    // Entity fields
    judiciary: hit._source.judiciary,
    parties: hit._source.parties,
    dates: hit._source.dates,
    jurisdictions: hit._source.jurisdictions,
    case_names: hit._source.case_names,
    topics: hit._source.topics,
    case_numbers: hit._source.case_numbers,
    language: hit._source.language,
    ...(options.includeMetadata && { metadata: hit._source })
  }));

  // Sort by page number for consistent ordering
  results.sort((a: SearchResult, b: SearchResult) => (a.page_start || 0) - (b.page_start || 0));

  // If no results and we have docIds, fallback to getting ALL chunks from those documents
  if (results.length === 0 && docIdsToSearch.length > 0) {
    logger.info('⚠️ Text search returned no results, falling back to get all chunks from attached documents...');

    // Get all chunks from each document
    const allChunks: SearchResult[] = [];
    for (const docId of docIdsToSearch) {
      try {
        const docChunks = await getDocumentChunks(docId, {
          size: options.size || 1000,  // Get all chunks
          tenantId: options.tenantId,
          includeMetadata: options.includeMetadata
        });
        allChunks.push(...docChunks);
        logger.info(`✅ Retrieved ${docChunks.length} chunks from document ${docId}`);
      } catch (error: any) {
        logger.warn(`⚠️ Failed to get chunks for document ${docId}:`, error.message);
      }
    }

    // Sort by page number and limit to requested size
    results = allChunks
      .sort((a, b) => (a.page_start || 0) - (b.page_start || 0))
      .slice(0, options.size || 1000);

    logger.info(`✅ Fallback retrieved ${results.length} total chunks from ${docIdsToSearch.length} document(s)`);
  }

  // Apply file extension filter if specified in QuerySpec
  if (options.querySpec?.filters?.file_extensions && options.querySpec.filters.file_extensions.length > 0) {
    const allowedExtensions = options.querySpec.filters.file_extensions.map(ext => ext.toLowerCase());
    const beforeFilter = results.length;
    results = results.filter((result: any) => {
      if (!result.original_file_name) return false;
      const fileName = result.original_file_name.toLowerCase();
      const fileExtension = fileName.split('.').pop()?.toLowerCase();
      return fileExtension && allowedExtensions.includes(fileExtension);
    });
    if (beforeFilter > results.length) {
      logger.info(`📊 File extension filter: ${beforeFilter} → ${results.length} chunks`);
    }
  }

  // Apply document type filter post-search (since doc_type might not be in chunks index)
  if (options.querySpec?.filters?.doc_types && options.querySpec.filters.doc_types.length > 0) {
    const allowedDocTypes = options.querySpec.filters.doc_types.map(t => t.toLowerCase());
    results = results.filter((result: any) => {
      // Check if filename or text contains document type keywords
      const fileName = (result.original_file_name || '').toLowerCase();
      const text = (result.text || '').toLowerCase();

      return allowedDocTypes.some(docType => {
        const keywords: Record<string, string[]> = {
          'invoice': ['invoice', 'inv-', 'inv_'],
          'shipping_document': ['shipping', 'shipment', 'delivery', 'packing list', 'bill of lading'],
          'purchase_order': ['purchase order', 'po-', 'po_', 'p.o.'],
          'receipt': ['receipt', 'rec-', 'rec_'],
          'bill': ['bill', 'billing'],
          'statement': ['statement', 'stmt'],
          'report': ['report', 'rpt'],
          'memo': ['memo', 'memorandum'],
          'letter': ['letter'],
          'email': ['email', 'e-mail'],
          'contract': ['contract', 'agreement'],
          'agreement': ['agreement', 'contract'],
          'order': ['order', 'court order'],
          'judgment': ['judgment', 'judgement'],
          'case_law': ['case', 'law', 'legal'],
        };

        const typeKeywords = keywords[docType] || [docType];
        return typeKeywords.some(keyword => fileName.includes(keyword) || text.includes(keyword));
      });
    });
  }

  // Apply document date filtering post-search (using dates field)
  results = filterByDocumentDates(results, options.querySpec?.date_range);

  return results;
}

// OpenSearch clause limit (max 1024 per request)
const MAX_OPENSEARCH_CLAUSES = 1024; // OpenSearch's default limit per request
const CLAUSE_SAFETY_MARGIN = 200; // Reserved for wrappers/base
const BASE_QUERY_CLAUSES = 10; // Vector/text core + filters
const MAX_SAFE_CLAUSES = MAX_OPENSEARCH_CLAUSES - CLAUSE_SAFETY_MARGIN; // ≈824
const MAX_SHOULD_CLAUSES = 100; // Hard cap on should clauses
const MAX_ENTITIES_PER_QUERY = 300; // Limit entities to prevent clause overflow (legacy, will be overridden by budget)

/**
 * Count total clauses in an OpenSearch query structure
 * Recursively counts clauses including nested bool queries
 * 
 * OpenSearch counts each element in must/should/filter/must_not arrays as a separate clause.
 * A nested bool query counts as 1 clause (the bool wrapper itself), and its internal
 * clauses are counted separately.
 * 
 * Example:
 * { bool: { should: [clause1, clause2, { bool: { should: [clause3] } }] } }
 * Total: 1 (clause1) + 1 (clause2) + 1 (nested bool) + 1 (clause3) = 4 clauses
 */
function countClausesInQuery(query: any): number {
  if (!query || typeof query !== 'object') {
    return 0;
  }

  // If it's a bool query, count all clauses in must/should/filter/must_not
  if (query.bool) {
    let count = 0;

    // Helper to count clauses in an array
    const countClausesInArray = (clauses: any[]): number => {
      let arrayCount = 0;
      for (const clause of clauses) {
        if (clause.bool) {
          // Nested bool counts as 1 clause, plus recursively count its internal clauses
          arrayCount += 1 + countClausesInQuery(clause);
        } else {
          // Regular clause counts as 1
          arrayCount += 1;
        }
      }
      return arrayCount;
    };

    if (Array.isArray(query.bool.must)) {
      count += countClausesInArray(query.bool.must);
    }
    if (Array.isArray(query.bool.should)) {
      count += countClausesInArray(query.bool.should);
    }
    if (Array.isArray(query.bool.filter)) {
      count += countClausesInArray(query.bool.filter);
    }
    if (Array.isArray(query.bool.must_not)) {
      count += countClausesInArray(query.bool.must_not);
    }

    return count;
  }

  // For other query types (match, match_phrase, terms, multi_match, knn, etc.), count as 1 clause
  return 1;
}

/**
 * Limit clauses to prevent exceeding OpenSearch's 1024 limit
 * Chunks clauses and combines them efficiently
 */
function limitClausesToMax(clauses: any[], maxClauses: number, useTermsForMany: boolean = true): any[] {
  if (clauses.length <= maxClauses) {
    return clauses;
  }

  logger.warn(`⚠️ Limiting clauses from ${clauses.length} to ${maxClauses} to prevent OpenSearch error`);

  // If we have too many clauses, use terms/multi_match for efficiency
  if (useTermsForMany && clauses.length > 100) {
    // Extract values from match_phrase clauses
    const values: string[] = [];
    let field: string | null = null;

    for (const clause of clauses.slice(0, maxClauses)) {
      if (clause.match_phrase) {
        const clauseField = Object.keys(clause.match_phrase)[0];
        if (!field) field = clauseField;
        if (field === clauseField) {
          const queryValue = clause.match_phrase[clauseField];
          const value = typeof queryValue === 'string' ? queryValue : queryValue?.query || '';
          if (value) values.push(value);
        }
      }
    }

    if (values.length > 0 && field) {
      if (field === 'parties') {
        return [{
          terms: {
            [field]: values
          }
        }];
      } else {
        return [{
          multi_match: {
            query: values.join(' '),
            fields: [field === 'text' ? 'text^2' : field],
            type: 'phrase',
            operator: 'or'
          }
        }];
      }
    }
  }

  // Otherwise, just slice to max
  return clauses.slice(0, maxClauses);
}

/**
 * Build entity-based query with proper bool structure
 * Uses match_phrase for identifiers (text field) and parties (parties field)
 * Determines must vs should based on query requirements
 * Includes safeguards to prevent exceeding OpenSearch clause limits
 * 
 * Supports bilingual search: if translatedQueryText is provided, both original and translated
 * queries are added to should clauses to ensure comprehensive document retrieval across languages.
 * 
 * Note: doc_type filtering is not supported at chunk level as the field doesn't exist
 * in the chunks index. Use post-search filtering or query DOCS_INDEX for document-level filtering.
 */
function buildEntityBasedQuery(
  querySpec?: import('../types/queryTransformation').QuerySpec,
  queryVector?: number[],
  queryText?: string,
  options: SearchOptions = {},
  translatedQueryText?: string
): any {
  // Note: doc_types filter is not applied here as doc_type field doesn't exist in chunks index

  const mustClauses: any[] = [];
  const shouldClauses: any[] = [];

  // Note: doc_type filter is NOT applied here because doc_type field does not exist
  // in the chunks index. Document type filtering should be done post-search or
  // at the document level (DOCS_INDEX), not at the chunk level.

  // Phase 1: Budget slicing - compute entity budget BEFORE generating clauses
  // Reserve clauses for vector/text (2) and base query structure
  const entityBudget = MAX_SAFE_CLAUSES - BASE_QUERY_CLAUSES - 2; // Reserve for vector/text
  const idBudget = Math.floor(entityBudget * 0.6); // 60% for identifiers
  const partyBudget = Math.floor(entityBudget * 0.4); // 40% for parties

  // 1. Identifiers - match_phrase on text field
  // Phase 1: Slice identifiers based on budget BEFORE generating clauses
  if (querySpec?.exactIdentifiers && querySpec.exactIdentifiers.length > 0) {
    // Apply budget slicing: use the smaller of idBudget or MAX_ENTITIES_PER_QUERY
    const maxIdentifiers = Math.min(idBudget, MAX_ENTITIES_PER_QUERY);
    const identifiers = querySpec.exactIdentifiers.slice(0, maxIdentifiers);

    if (querySpec.exactIdentifiers.length > maxIdentifiers) {
      logger.warn(`⚠️ Budget slicing: Limited identifiers from ${querySpec.exactIdentifiers.length} to ${maxIdentifiers} (budget: ${idBudget})`);
    }

    // Phase 1: Lower threshold from 100 to 50 for multi_match fallback
    if (identifiers.length > 50) {
      // Use multi_match with operator 'or' for many identifiers
      const rc = querySpec.retrievalCharacteristics;
      const identifiersInMust = rc?.identifiersInMust !== false;

      const identifierQuery = {
        multi_match: {
          query: identifiers.join(' '),
          fields: ['text^2'],
          type: 'phrase',
          operator: 'or'
        }
      };

      if (identifiersInMust) {
        mustClauses.push(identifierQuery);
      } else {
        shouldClauses.push(identifierQuery);
      }

      logger.warn(`⚠️ Too many identifiers (${querySpec.exactIdentifiers.length}), using multi_match instead of individual clauses. Limited to ${identifiers.length}.`);
    } else {
      // Use individual match_phrase clauses for smaller sets
      const identifierClauses = identifiers.map(identifier => ({
        match_phrase: {
          text: identifier
        }
      }));

      const rc = querySpec.retrievalCharacteristics;
      const identifiersInMust = rc?.identifiersInMust !== false;

      if (identifiersInMust) {
        mustClauses.push(...identifierClauses);
      } else {
        shouldClauses.push(...identifierClauses);
      }

    }
  }

  // 2. Parties - match_phrase on parties field AND text field
  // Phase 1: Slice parties based on budget BEFORE generating clauses
  if (querySpec?.parties && querySpec.parties.length > 0) {
    // Apply budget slicing: use the smaller of partyBudget or MAX_ENTITIES_PER_QUERY
    const maxParties = Math.min(partyBudget, MAX_ENTITIES_PER_QUERY);
    const parties = querySpec.parties.slice(0, maxParties);

    if (querySpec.parties.length > maxParties) {
      logger.warn(`⚠️ Budget slicing: Limited parties from ${querySpec.parties.length} to ${maxParties} (budget: ${partyBudget})`);
    }

    // Phase 1: Lower threshold from 100 to 50 for terms fallback
    if (parties.length > 50) {
      // Use terms query for many parties (more efficient)
      const rc = querySpec.retrievalCharacteristics;
      const partiesInMust = rc?.partiesInMust === true;

      // Search in parties field
      const partyQuery = {
        terms: {
          parties: parties
        }
      };

      // Also search in text field to catch mentions not in parties field
      const partyTextQuery = {
        multi_match: {
          query: parties.join(' '),
          fields: ['text^2'],
          type: 'phrase',
          operator: 'or'
        }
      };

      if (partiesInMust) {
        mustClauses.push(partyQuery, partyTextQuery);
      } else {
        shouldClauses.push(partyQuery, partyTextQuery);
      }

      logger.warn(`⚠️ Too many parties (${querySpec.parties.length}), using terms query instead of individual clauses. Limited to ${parties.length}.`);
    } else {
      // Use individual match_phrase clauses for smaller sets
      // Search in both parties field and text field
      const partyClauses = parties.flatMap(party => [
        {
          match_phrase: {
            parties: party
          }
        },
        {
          match_phrase: {
            text: party
          }
        }
      ]);

      const rc = querySpec.retrievalCharacteristics;
      const partiesInMust = rc?.partiesInMust === true;

      if (partiesInMust) {
        mustClauses.push(...partyClauses);
      } else {
        shouldClauses.push(...partyClauses);
      }

    }
  }
  // 2b. Discovery Layer Entities - match_phrase on respective fields for boosting
  if (querySpec?.events && querySpec.events.length > 0) {
    const events = querySpec.events.slice(0, 5); // Limit to top 5
    const eventClauses = events.map(event => ({
      match_phrase: { events: { query: event, boost: 2.0 } }
    }));
    shouldClauses.push(...eventClauses);
  }

  if (querySpec?.incidents && querySpec.incidents.length > 0) {
    const incidents = querySpec.incidents.slice(0, 5);
    const incidentClauses = incidents.map(incident => ({
      match_phrase: { incidents: { query: incident, boost: 2.0 } }
    }));
    shouldClauses.push(...incidentClauses);
  }

  if (querySpec?.people_involved && querySpec.people_involved.length > 0) {
    const people = querySpec.people_involved.slice(0, 10);
    const peopleClauses = people.map(person => ({
      match_phrase: { people_involved: { query: person, boost: 1.5 } }
    }));
    shouldClauses.push(...peopleClauses);
  }

  if (querySpec?.emails_involved && querySpec.emails_involved.length > 0) {
    const emails = querySpec.emails_involved.slice(0, 10);
    const emailClauses = emails.map(email => ({
      match_phrase: { emails_involved: { query: email, boost: 1.5 } }
    }));
    shouldClauses.push(...emailClauses);
  }

  // 3. Add vector/semantic search to should if available
  // Vector embeddings are language-agnostic, so one vector search works for both languages
  if (queryVector && queryText) {
    const vectorClause = buildVectorClause(queryVector, options.size || 10);
    shouldClauses.push(vectorClause);

    // CRITICAL FIX: Detect rewrite-risk queries (long questions cause match_phrase rewrite explosion)
    const tokenCount = queryText.trim().split(/\s+/).length;
    const isRewriteRisk = tokenCount > 20 || queryText.length > 120;

    if (isRewriteRisk) {
      // Use multi_match with auto_generate_synonyms_phrase_query: false to prevent rewrite explosion
      logger.info('🛡️ Rewrite-risk query detected, using multi_match (not match_phrase):', {
        queryLength: queryText.length,
        tokenCount,
        queryPreview: queryText.substring(0, 100)
      });

      shouldClauses.push({
        multi_match: {
          query: queryText,
          fields: [`${TEXT_FIELD}^3`, 'doc_id^1.5'],
          type: 'best_fields',
          operator: 'and',
          auto_generate_synonyms_phrase_query: false  // CRITICAL: Prevents synonym expansion rewrite
        }
      });

      // Add bilingual search: if translated query exists and is different, add it too
      if (translatedQueryText && translatedQueryText.trim() !== queryText.trim()) {
        shouldClauses.push({
          multi_match: {
            query: translatedQueryText,
            fields: [`${TEXT_FIELD}^3`, 'doc_id^1.5'],
            type: 'best_fields',
            operator: 'and',
            auto_generate_synonyms_phrase_query: false
          }
        });
      }
    } else {
      // Short queries: use standard multi_match
      // Only use fuzziness for topic-ish queries (not identifiers/parties)
      const useFuzziness = shouldUseFuzziness(queryText);

      shouldClauses.push({
        multi_match: {
          query: queryText,
          fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
          type: 'best_fields',
          ...(useFuzziness ? { fuzziness: 'AUTO' } : {})
        }
      });

      // Add bilingual search: if translated query exists and is different, add it too
      if (translatedQueryText && translatedQueryText.trim() !== queryText.trim()) {
        const useFuzzinessTranslated = shouldUseFuzziness(translatedQueryText);
        shouldClauses.push({
          multi_match: {
            query: translatedQueryText,
            fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
            type: 'best_fields',
            ...(useFuzzinessTranslated ? { fuzziness: 'AUTO' } : {})
          }
        });
      }
    }
  }

  // Build final bool query
  const boolQuery: any = {};

  if (mustClauses.length > 0) {
    boolQuery.must = mustClauses;
  }

  if (shouldClauses.length > 0) {
    // Phase 1: Hard cap should clauses
    if (shouldClauses.length > MAX_SHOULD_CLAUSES) {
      logger.warn(`⚠️ Hard cap: Truncating should clauses from ${shouldClauses.length} to ${MAX_SHOULD_CLAUSES}`);
      shouldClauses.length = MAX_SHOULD_CLAUSES;
    }

    boolQuery.should = shouldClauses;
    // Only require should match if we have must clauses (strict mode)
    // Otherwise, should clauses are optional boosts
    if (mustClauses.length > 0) {
      boolQuery.minimum_should_match = 0; // Must clauses are required, should are optional
    } else {
      boolQuery.minimum_should_match = 1; // At least one should clause must match
    }
  }

  const finalQuery = {
    bool: boolQuery
  };

  // Phase 2: Check clause count and apply fallback if needed
  const clauseCount = countClausesInQuery(finalQuery);
  let fallbackModeUsed = false;
  let fallbackMode: string | null = null;

  if (clauseCount > MAX_SAFE_CLAUSES) {
    logger.warn(`⚠️ Query has ${clauseCount} clauses, exceeding safe limit of ${MAX_SAFE_CLAUSES}. Applying fallback...`);
    fallbackModeUsed = true;

    // Fallback A (preferred): Vector-only + filters
    if (queryVector) {
      fallbackMode = 'vector-only';
      logger.info('🔄 Fallback A: Using vector-only search with filters');

      // Keep only vector clause and must clauses (filters)
      const fallbackShould: any[] = [];
      const vectorClause = buildVectorClause(queryVector, options.size || 10);
      fallbackShould.push(vectorClause);

      // Keep must clauses (they're likely filters)
      return {
        bool: {
          must: mustClauses.length > 0 ? mustClauses : undefined,
          should: fallbackShould,
          minimum_should_match: 1
        }
      };
    } else {
      // Fallback B: Single multi_match + filters
      fallbackMode = 'single-multi-match';
      logger.info('🔄 Fallback B: Using single multi_match with filters');

      // Collect all identifiers and parties for single multi_match
      const allTerms: string[] = [];
      if (querySpec?.exactIdentifiers) {
        allTerms.push(...querySpec.exactIdentifiers.slice(0, 100));
      }
      if (querySpec?.parties) {
        allTerms.push(...querySpec.parties.slice(0, 100));
      }
      if (queryText) {
        allTerms.push(queryText);
      }

      const combinedQuery = allTerms.join(' ');

      return {
        bool: {
          must: mustClauses.length > 0 ? mustClauses : undefined,
          should: [{
            multi_match: {
              query: combinedQuery,
              fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5', 'parties^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO'
            }
          }],
          minimum_should_match: 1
        }
      };
    }
  }

  // Final validation: Count actual clauses in the final query
  const finalClauseCount = countClausesInQuery(finalQuery);
  if (finalClauseCount > MAX_OPENSEARCH_CLAUSES) {
    logger.error(`❌ Final query has ${finalClauseCount} clauses, exceeding OpenSearch limit of ${MAX_OPENSEARCH_CLAUSES}`);
    throw new Error(`Query exceeds OpenSearch clause limit. Total clauses: ${finalClauseCount}, limit: ${MAX_OPENSEARCH_CLAUSES}. Please reduce parties/identifiers.`);
  }

  return finalQuery;
}

/**
 * Build adaptive query based on retrieval characteristics
 * Uses strict term matching for exact codes, semantic matching for other terms
 * Supports bilingual search with translatedQueryText parameter
 */
function buildAdaptiveQuery(
  queryVector: number[],
  queryText: string,
  characteristics?: import('../types/queryTransformation').RetrievalCharacteristics,
  options: SearchOptions = {},
  translatedQueryText?: string
): any {
  const hasExactCodes = characteristics?.hasExactCodes && characteristics.hasExactCodes.length > 0;

  if (hasExactCodes && characteristics.hasExactCodes) {
    // Build strict term/phrase matching for codes
    const codeClauses = characteristics.hasExactCodes.map(code => ({
      match_phrase: {
        [TEXT_FIELD]: {
          query: code,
          boost: 10.0
        }
      }
    }));

    // Build semantic terms from query (remove codes)
    const semanticTerms = queryText
      .split(/\s+/)
      .filter(term => {
        const upperTerm = term.toUpperCase();
        return !characteristics.hasExactCodes!.some(code =>
          upperTerm.includes(code.toUpperCase()) || code.toUpperCase().includes(upperTerm)
        );
      })
      .filter(term => term.length > 2)
      .join(' ');

    const vectorClause = buildVectorClause(queryVector, options.size || 10);

    // Build query with codes in must, semantic terms in should
    const shouldClauses: any[] = [vectorClause];

    if (semanticTerms.trim().length > 0) {
      shouldClauses.push({
        multi_match: {
          query: semanticTerms,
          fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
          type: 'best_fields',
          fuzziness: 'AUTO'
        }
      });
    }

    // Add bilingual search: if translated query exists, add it too
    if (translatedQueryText && translatedQueryText.trim() !== queryText.trim()) {
      // Extract semantic terms from translated query (remove codes)
      const translatedSemanticTerms = translatedQueryText
        .split(/\s+/)
        .filter(term => {
          const upperTerm = term.toUpperCase();
          return !characteristics.hasExactCodes!.some(code =>
            upperTerm.includes(code.toUpperCase()) || code.toUpperCase().includes(upperTerm)
          );
        })
        .filter(term => term.length > 2)
        .join(' ');

      if (translatedSemanticTerms.trim().length > 0) {
        shouldClauses.push({
          multi_match: {
            query: translatedSemanticTerms,
            fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
            type: 'best_fields',
            fuzziness: 'AUTO'
          }
        });
      }
    }

    return {
      bool: {
        must: codeClauses,
        should: shouldClauses,
        minimum_should_match: 0 // Codes are required, semantic terms are optional boost
      }
    };
  }

  // Default: use existing hybrid query building
  const vectorClause = buildVectorClause(queryVector, options.size || 10);
  const shouldClauses: any[] = [
    vectorClause,
    {
      multi_match: {
        query: queryText,
        fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
        type: 'best_fields',
        fuzziness: 'AUTO'
      }
    }
  ];

  // Add bilingual search: if translated query exists, add it too
  if (translatedQueryText && translatedQueryText.trim() !== queryText.trim()) {
    shouldClauses.push({
      multi_match: {
        query: translatedQueryText,
        fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
        type: 'best_fields',
        fuzziness: 'AUTO'
      }
    });
  }

  // Add exact match boosting if exact matches are detected
  try {
    const { extractExactMatches, buildExactMatchBoosts } = require('../utils/exactMatchDetection');
    const exactMatches = extractExactMatches(queryText);

    if (exactMatches.length > 0) {
      const exactMatchBoosts = buildExactMatchBoosts(exactMatches);
      shouldClauses.push(...exactMatchBoosts);
    }
  } catch (error) {
    // Continue without exact match boosts
  }

  return {
    bool: {
      should: shouldClauses
    }
  };
}

// Hybrid search combining vector and text search
export async function searchChunksHybrid(
  queryVector: number[],
  queryText: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  try {
    // Apply docId filter from QuerySpec if available
    const effectiveDocId = options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 0
      ? options.querySpec.doc_refs[0]
      : options.docId;

    // Build filters array
    const filters: any[] = [];
    // tenant_id filter removed - field doesn't exist in OpenSearch index
    if (effectiveDocId) {
      // If QuerySpec has multiple doc_refs, use terms query for multiple docs
      if (options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 1) {
        filters.push({ terms: { doc_id: options.querySpec.doc_refs } });
      } else {
        filters.push({ term: { doc_id: effectiveDocId } });
      }
    }

    // Add QuerySpec filters (date range, parties, etc.)
    const querySpecFilters = buildQuerySpecFilters(options.querySpec);
    filters.push(...querySpecFilters);

    // Use entity-based query building if QuerySpec has entities (identifiers, parties)
    // Otherwise fall back to adaptive query building
    // Note: doc_types are not used here as doc_type field doesn't exist in chunks index
    const hasEntities = (options.querySpec?.exactIdentifiers && options.querySpec.exactIdentifiers.length > 0) ||
      (options.querySpec?.parties && options.querySpec.parties.length > 0);

    let queryClause: any;

    // 🌐 BILINGUAL SEARCH: Detect if query is Korean and get translation
    let translatedQueryText: string | undefined;
    const isKorean = /[\uAC00-\uD7A3]/.test(queryText);

    if (isKorean) {
      try {
        const detectedLang = await detectLanguage(queryText);

        if (detectedLang === 'ko') {
          logger.info('🌐 Korean query detected, generating English translation for bilingual search');
          translatedQueryText = await translateQuery(queryText, 'ko', 'en');

          logger.info('🌐 Bilingual search enabled:', {
            original: queryText.substring(0, 100),
            translated: translatedQueryText.substring(0, 100),
            originalLanguage: 'ko',
            translatedLanguage: 'en'
          });
        }
      } catch (error) {
        logger.warn('⚠️ Failed to generate translation for bilingual search, continuing with original query:', error);
        // Continue with original query only
      }
    }

    if (hasEntities) {
      // Phase 0: Log clause prediction before building query
      const identifiersCount = options.querySpec?.exactIdentifiers?.length || 0;
      const partiesCount = options.querySpec?.parties?.length || 0;
      // Estimate: each identifier/party = 1 clause, +2 for vector/text, +filters
      const estimatedBaseClauses = 2; // vector + text
      const estimatedEntityClauses = identifiersCount + partiesCount;
      const estimatedFilterClauses = filters.length;
      const predictedClauseCount = estimatedBaseClauses + estimatedEntityClauses + estimatedFilterClauses;

      logger.info('📊 Clause prediction (hybrid):', {
        requestType: 'hybrid',
        predictedClauseCount,
        identifiersCountUsed: identifiersCount,
        partiesCountUsed: partiesCount,
        estimatedBaseClauses,
        estimatedEntityClauses,
        estimatedFilterClauses,
        querySpecFlags: {
          disableQueryExpansion: options.querySpec?.retrievalCharacteristics?.disableQueryExpansion,
          useShouldClause: options.querySpec?.retrievalCharacteristics?.useShouldClause,
          useDeterministicMode: options.querySpec?.retrievalCharacteristics?.useDeterministicMode,
          requiresExhaustiveRetrieval: options.querySpec?.retrievalCharacteristics?.requiresExhaustiveRetrieval
        },
        hasTranslation: !!translatedQueryText
      });

      // Use entity-based query building (proper bool structure with term/match_phrase)
      queryClause = buildEntityBasedQuery(options.querySpec, queryVector, queryText, options, translatedQueryText);

      // Phase 0: Log actual clause count after building query
      const actualClauseCount = countClausesInQuery(queryClause);
      // Note: fallbackModeUsed will be set in buildEntityBasedQuery if fallback is applied
      logger.info('📊 Actual clause count (hybrid):', {
        requestType: 'hybrid',
        actualClauseCount,
        predictedClauseCount,
        difference: actualClauseCount - predictedClauseCount,
        queryStructure: {
          hasMust: !!queryClause.bool?.must,
          mustCount: queryClause.bool?.must?.length || 0,
          hasShould: !!queryClause.bool?.should,
          shouldCount: queryClause.bool?.should?.length || 0
        }
      });

      logger.info('🎯 Using entity-based query building:', {
        hasIdentifiers: identifiersCount > 0,
        hasParties: partiesCount > 0,
        hasTranslation: !!translatedQueryText
      });
    } else if (options.querySpec?.retrievalCharacteristics) {
      // Use adaptive query building for exact codes
      queryClause = buildAdaptiveQuery(queryVector, queryText, options.querySpec.retrievalCharacteristics, options, translatedQueryText);
    } else {
      // Default hybrid query building
      const vectorClause = buildVectorClause(queryVector, options.size || 10);
      const shouldClauses: any[] = [
        vectorClause,
        {
          multi_match: {
            query: queryText,
            fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
            type: 'best_fields',
            fuzziness: 'AUTO'
          }
        }
      ];

      // Add bilingual search: if translated query exists, add it too
      if (translatedQueryText && translatedQueryText.trim() !== queryText.trim()) {
        shouldClauses.push({
          multi_match: {
            query: translatedQueryText,
            fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
            type: 'best_fields',
            fuzziness: 'AUTO'
          }
        });
      }

      // Add exact match boosting if exact matches are detected
      try {
        const exactMatches = extractExactMatches(queryText);

        if (exactMatches.length > 0) {
          logger.info('🎯 Adding exact match boosts to hybrid search:', { exactMatches });
          const exactMatchBoosts = buildExactMatchBoosts(exactMatches);
          shouldClauses.push(...exactMatchBoosts);
        }
      } catch (error) {
        logger.warn('Failed to add exact match boosts:', error);
      }

      queryClause = {
        bool: {
          should: shouldClauses
        }
      };
    }

    // ✅ For exhaustive queries, use much higher size to fetch more chunks
    // Use utility function instead of inline check
    const requiresExhaustive = isExhaustiveQuery(options.querySpec);
    const defaultSize = requiresExhaustive ? 2000 : 10;  // 2000 for exhaustive, 10 for normal
    const finalSize = options.size || defaultSize;

    if (requiresExhaustive && finalSize < 2000) {
      logger.warn(`⚠️ Exhaustive query but size=${finalSize} is low, consider increasing to 2000+`);
    }

    const body = {
      size: finalSize,
      // ✅ _source exclusion: prevents OS from returning embedding (~6 KB/chunk) and other fat fields
      _source: {
        excludes: ['embedding', 's3_url', 'model_version', 'start_index', 'end_index']
      },
      query: {
        bool: {
          ...queryClause.bool,
          filter: filters
        }
      },
      ...(options.minScore ? { min_score: options.minScore } : {})
    };

    // Phase 0: Log final clause count before sending to OpenSearch
    // Phase 2: Emergency final check - force fallback if > 1000 clauses
    let finalClauseCount = countClausesInQuery(body.query);
    let emergencyFallbackApplied = false;

    if (finalClauseCount > 1000) {
      logger.error(`🚨 Emergency: Final query has ${finalClauseCount} clauses (> 1000), forcing vector-only fallback`);
      emergencyFallbackApplied = true;

      // Force fallback A: Vector-only + filters
      if (queryVector) {
        const vectorClause = buildVectorClause(queryVector, finalSize);
        body.query = {
          bool: {
            filter: filters,
            should: [vectorClause],
            minimum_should_match: 1
          }
        };
        finalClauseCount = countClausesInQuery(body.query);
        logger.warn(`🔄 Emergency fallback applied: Reduced to ${finalClauseCount} clauses (vector-only)`);
      } else {
        logger.error('🚨 Emergency: Cannot apply vector-only fallback (no queryVector). Using minimal query.');
        // Minimal fallback: just filters
        body.query = {
          bool: {
            filter: filters
          }
        };
        finalClauseCount = countClausesInQuery(body.query);
      }
    }

    logger.info('📊 Final clause count before OpenSearch request (hybrid):', {
      requestType: 'hybrid',
      finalClauseCount,
      queryClauseCount: countClausesInQuery(queryClause),
      filterCount: filters.length,
      fallbackModeUsed: emergencyFallbackApplied,
      emergencyFallbackApplied
    });


    // ✅ Show simplified query structure (without huge vector)
    const simplifiedQuery: any = {
      size: body.size,
      query: {
        bool: {}
      }
    };

    if (body.query.bool.should) {
      simplifiedQuery.query.bool.should = body.query.bool.should.map((clause: any) => {
        if (clause.knn) {
          return { type: 'knn', field: clause.knn.field, k: clause.knn.k };
        } else if (clause.multi_match) {
          return {
            type: 'multi_match',
            query: clause.multi_match.query, // ✅ THE ACTUAL QUERY TEXT
            fields: clause.multi_match.fields,
            matchType: clause.multi_match.type
          };
        } else if (clause.match_phrase) {
          const field = Object.keys(clause.match_phrase)[0];
          return {
            type: 'match_phrase',
            field: field,
            query: clause.match_phrase[field] // ✅ THE ACTUAL QUERY TEXT
          };
        }
        return { type: 'other', clause: Object.keys(clause)[0] };
      });
    }

    if (body.query.bool.must) {
      simplifiedQuery.query.bool.must = body.query.bool.must.map((clause: any) => {
        if (clause.match_phrase) {
          const field = Object.keys(clause.match_phrase)[0];
          return {
            type: 'match_phrase',
            field: field,
            query: clause.match_phrase[field] // ✅ THE ACTUAL QUERY TEXT
          };
        } else if (clause.term) {
          return {
            type: 'term',
            field: Object.keys(clause.term)[0],
            value: Object.values(clause.term)[0]
          };
        } else if (clause.terms) {
          return {
            type: 'terms',
            field: Object.keys(clause.terms)[0],
            values: Object.values(clause.terms)[0]
          };
        }
        return { type: 'other', clause: Object.keys(clause)[0] };
      });
    }

    if (body.query.bool.filter) {
      simplifiedQuery.query.bool.filter = body.query.bool.filter.map((f: any) => {
        if (f.term) {
          return { type: 'term', field: Object.keys(f.term)[0], value: Object.values(f.term)[0] };
        } else if (f.terms) {
          return { type: 'terms', field: Object.keys(f.terms)[0], values: Object.values(f.terms)[0] };
        }
        return { type: 'filter', filter: Object.keys(f)[0] };
      });
    }

    if (body.min_score) {
      simplifiedQuery.min_score = body.min_score;
    }

    const hybridSearchDetails = {
      index: CHUNKS_INDEX,
      vectorField: VECTOR_FIELD,
      textField: TEXT_FIELD,
      vectorLength: queryVector.length,
      queryText: queryText.substring(0, 100),
      size: options.size || 10,
      filters: filters.length,
      hasMinScore: !!options.minScore
    };

    // Log full query structure without embeddings for debugging
    const sanitizedBody = sanitizeQueryForLogging(body);
    logger.info('🔍 Hybrid search query structure (without embeddings):', {
      queryStructure: JSON.stringify(sanitizedBody.query, null, 2),
      size: body.size,
      minScore: body.min_score,
      clauseCount: countClausesInQuery(body.query),
      querySummary: {
        hasBool: !!body.query?.bool,
        hasMust: !!body.query?.bool?.must,
        mustCount: body.query?.bool?.must?.length || 0,
        hasShould: !!body.query?.bool?.should,
        shouldCount: body.query?.bool?.should?.length || 0,
        hasFilter: !!body.query?.bool?.filter,
        filterCount: body.query?.bool?.filter?.length || 0
      }
    });

    logger.info('🔍 Hybrid search details:', hybridSearchDetails);

    // CRITICAL FIX: Catch too_many_nested_clauses error and retry with vector-only
    const targetIndex = options.chunksIndex || CHUNKS_INDEX;
    let response: any;
    try {
      response = await request(`/${targetIndex}/_search`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
    } catch (error: any) {
      const errorMessage = error.message || String(error);
      if (errorMessage.includes('too_many_nested_clauses')) {
        logger.warn('🔄 too_many_nested_clauses detected, retrying with vector-only fallback');

        // Build vector-only query (no full-text clauses to avoid rewrite)
        const vectorOnlyBody = {
          size: body.size,
          query: {
            bool: {
              filter: body.query.bool.filter,
              should: queryVector ? [buildVectorClause(queryVector, body.size)] : undefined,
              minimum_should_match: queryVector ? 1 : 0
            }
          },
          ...(body.min_score ? { min_score: body.min_score } : {})
        };

        // Retry once with vector-only
        try {
          response = await request(`/${targetIndex}/_search`, {
            method: 'POST',
            body: JSON.stringify(vectorOnlyBody)
          });
          logger.info('✅ Vector-only retry succeeded');
        } catch (retryError) {
          logger.error('❌ Vector-only retry also failed:', retryError);
          throw error; // Throw original error
        }
      } else {
        throw error; // Re-throw if not the specific error
      }
    }

    // Log raw hits header for debugging (total and max_score)
    const hybridHitsHeader = {
      total: response.hits?.total,
      max_score: response.hits?.max_score,
      hitsReturned: response.hits?.hits?.length || 0
    };
    logger.info(`📊 OpenSearch hits header (hybrid): ${JSON.stringify(hybridHitsHeader)}`);

    const totalHits = response.hits?.total?.value || response.hits?.total || 0;
    const hitsReturned = response.hits?.hits?.length || 0;
    const docIdSample = Array.from(
      new Set(
        (response.hits?.hits || [])
          .map((h: any) => h?._source?.doc_id)
          .filter(Boolean)
      )
    ).slice(0, 5);
    const chunkIdSample = (response.hits?.hits || [])
      .map((h: any) => h?._source?.chunk_id)
      .filter(Boolean)
      .slice(0, 5);

    logger.info('✅ Hybrid search successful:', {
      totalHits,
      hitsReturned,
      queryText: queryText.substring(0, 100),
      querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
      docIdSample,
      chunkIdSample
    });

    // ✅ CRITICAL: Log warning if OpenSearch returned 0 hits
    if (hitsReturned === 0) {
      logger.warn('⚠️ OpenSearch returned 0 hits in hybrid search!', {
        totalHits,
        hitsReturned,
        queryText: queryText.substring(0, 200),
        querySpec: {
          query_text: options.querySpec?.query_text?.substring(0, 200) || 'MISSING',
          exactIdentifiers: options.querySpec?.exactIdentifiers,
          parties: options.querySpec?.parties,
          docTypes: options.querySpec?.filters?.doc_types,
          intent: options.querySpec?.intent
        },
        searchOptions: {
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          size: options.size
        }
      });
    }

    // Filter by file extension if specified in QuerySpec
    let results = response.hits.hits.map((hit: any) => ({
      _id: hit._id, // OpenSearch document ID for deduplication
      chunk_id: hit._source.chunk_id,
      doc_id: hit._source.doc_id,
      tenant_id: hit._source.tenant_id,
      original_file_name: hit._source.original_file_name,
      // s3_url excluded (huge expiring pre-signed URL — regenerated from s3_key server-side)
      // s3_key kept: needed by documentRoutes to generate fresh signed URLs for PDF viewing
      s3_key: hit._source.s3_key,
      text: hit._source.text,
      page_start: hit._source.page_start,
      page_end: hit._source.page_end,
      page_number: hit._source.page_number,
      section_title: hit._source.section_title,
      clause_number: hit._source.clause_number,
      source_context: hit._source.source_context,
      // start_index, end_index, model_version excluded from _source
      created_at: hit._source.created_at,
      score: hit._score,
      // Entity fields
      judiciary: hit._source.judiciary,
      parties: hit._source.parties,
      dates: hit._source.dates,
      jurisdictions: hit._source.jurisdictions,
      case_names: hit._source.case_names,
      topics: hit._source.topics,
      case_numbers: hit._source.case_numbers,
      language: hit._source.language,
      ...(options.includeMetadata && { metadata: hit._source })
    }));

    // Apply file extension filter if specified
    if (options.querySpec?.filters?.file_extensions && options.querySpec.filters.file_extensions.length > 0) {
      const allowedExtensions = options.querySpec.filters.file_extensions.map(ext => ext.toLowerCase());
      results = results.filter((result: any) => {
        if (!result.original_file_name) return false;
        const fileName = result.original_file_name.toLowerCase();
        const fileExtension = fileName.split('.').pop()?.toLowerCase();
        return fileExtension && allowedExtensions.includes(fileExtension);
      });
    }

    // Apply document type filter post-search (since doc_type might not be in chunks index)
    if (options.querySpec?.filters?.doc_types && options.querySpec.filters.doc_types.length > 0) {
      const allowedDocTypes = options.querySpec.filters.doc_types.map(t => t.toLowerCase());
      results = results.filter((result: any) => {
        // Check if filename or text contains document type keywords
        const fileName = (result.original_file_name || '').toLowerCase();
        const text = (result.text || '').toLowerCase();

        return allowedDocTypes.some(docType => {
          const keywords: Record<string, string[]> = {
            'invoice': ['invoice', 'inv-', 'inv_'],
            'shipping_document': ['shipping', 'shipment', 'delivery', 'packing list', 'bill of lading'],
            'purchase_order': ['purchase order', 'po-', 'po_', 'p.o.'],
            'receipt': ['receipt', 'rec-', 'rec_'],
            'bill': ['bill', 'billing'],
            'statement': ['statement', 'stmt'],
            'report': ['report', 'rpt'],
            'memo': ['memo', 'memorandum'],
            'letter': ['letter'],
            'email': ['email', 'e-mail'],
            'contract': ['contract', 'agreement'],
            'agreement': ['agreement', 'contract'],
            'order': ['order', 'court order'],
            'judgment': ['judgment', 'judgement'],
            'case_law': ['case', 'law', 'legal'],
          };

          const typeKeywords = keywords[docType] || [docType];
          return typeKeywords.some(keyword => fileName.includes(keyword) || text.includes(keyword));
        });
      });
    }

    return results;
  } catch (error: any) {
    const errorMsg = error.message || String(error);
    const errorDetails = {
      errorMessage: errorMsg,
      errorType: error.constructor?.name,
      errorStack: error.stack,
      fullError: JSON.stringify(error, Object.getOwnPropertyNames(error), 2),
      vectorField: VECTOR_FIELD,
      textField: TEXT_FIELD,
      index: CHUNKS_INDEX
    };

    // Use console.log to ensure visibility
    // console.error('❌ Hybrid search error details:', JSON.stringify(errorDetails, null, 2));
    // console.error('❌ Hybrid search error message:', errorMsg);
    // console.error('❌ Hybrid search error type:', error.constructor?.name);
    // console.error('❌ Hybrid search full error:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
    // console.error('❌ Vector field being used:', VECTOR_FIELD);
    // console.error('❌ Text field being used:', TEXT_FIELD);
    // console.error('❌ Index being used:', CHUNKS_INDEX);

    logger.error('❌ Hybrid search error details:', errorDetails);

    if (errorMsg.includes('not knn_vector type') ||
      errorMsg.includes('embedding') ||
      errorMsg.includes('field') ||
      errorMsg.includes('mapping') ||
      errorMsg.includes('Unknown key')) {
      // console.log('🔧 Vector field mapping issue detected in hybrid search, falling back to text-only...');
      // console.log('⚠️ Using text-only search until index mapping is fixed');
      logger.info('🔧 Vector field mapping issue detected in hybrid search, falling back to text-only...');
      logger.info('⚠️ Using text-only search until index mapping is fixed');
      return await searchChunksByText(queryText, options);
    }
    throw error;
  }
}

/**
 * Exhaustive search using OpenSearch scroll API
 * Retrieves all matching results up to a configurable limit with deterministic sorting
 */
export async function searchChunksExhaustive(
  queryVector: number[],
  queryText: string,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  // ✅ FIX: Respect options.size (up to 5000) instead of falling back to hard-coded 1000
  const maxExhaustiveResults = options.size || parseInt(process.env.MAX_EXHAUSTIVE_RESULTS || '2000', 10);

  try {
    // Apply docId filter from QuerySpec if available
    const effectiveDocId = options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 0
      ? options.querySpec.doc_refs[0]
      : options.docId;

    // Build filters array
    const filters: any[] = [];
    // tenant_id filter removed - field doesn't exist in OpenSearch index
    if (effectiveDocId) {
      if (options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 1) {
        filters.push({ terms: { doc_id: options.querySpec.doc_refs } });
      } else {
        filters.push({ term: { doc_id: effectiveDocId } });
      }
    }

    // Add QuerySpec filters (date range, parties, etc.)
    const querySpecFilters = buildQuerySpecFilters(options.querySpec);
    filters.push(...querySpecFilters);

    const vectorClause = buildVectorClause(queryVector, maxExhaustiveResults);

    // Build should clauses
    const shouldClauses: any[] = [
      vectorClause,
      {
        multi_match: {
          query: queryText,
          fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5'],
          type: 'best_fields',
          fuzziness: 'AUTO'
        }
      }
    ];

    // Add exact match boosting if exact matches are detected
    try {
      const exactMatches = extractExactMatches(queryText);

      if (exactMatches.length > 0) {
        logger.info('🎯 Adding exact match boosts to exhaustive search:', { exactMatches });
        const exactMatchBoosts = buildExactMatchBoosts(exactMatches);
        shouldClauses.push(...exactMatchBoosts);
      }
    } catch (error) {
      logger.warn('Failed to add exact match boosts:', error);
    }

    // Initial search with scroll
    const body = {
      size: Math.min(1000, maxExhaustiveResults), // Scroll batch size
      // ✅ _source exclusion: skip embedding (~6 KB/chunk) and fat unused fields
      _source: {
        excludes: ['embedding', 's3_url', 'model_version', 'start_index', 'end_index']
      },
      query: {
        bool: {
          should: shouldClauses,
          filter: filters
        }
      },
      sort: [
        { created_at: { order: 'asc' } },
        { _id: { order: 'asc' } }
      ],
      ...(options.minScore ? { min_score: options.minScore } : {})
    };


    logger.info('🔍 Exhaustive search (scroll) request:', {
      maxResults: maxExhaustiveResults,
      batchSize: body.size,
      queryText: queryText.substring(0, 100),
      querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
      hasFilters: filters.length > 0
    });

    // ✅ Show simplified query structure for exhaustive search
    const simplifiedExhaustiveQuery: any = {
      size: body.size,
      query: {
        bool: {}
      }
    };

    if (body.query.bool.should) {
      simplifiedExhaustiveQuery.query.bool.should = body.query.bool.should.map((clause: any) => {
        if (clause.knn) {
          return { type: 'knn', field: clause.knn.field, k: clause.knn.k };
        } else if (clause.multi_match) {
          return {
            type: 'multi_match',
            query: clause.multi_match.query, // ✅ THE ACTUAL QUERY TEXT
            fields: clause.multi_match.fields,
            matchType: clause.multi_match.type
          };
        }
        return { type: 'other', clause: Object.keys(clause)[0] };
      });
    }

    if (body.query.bool.filter) {
      simplifiedExhaustiveQuery.query.bool.filter = body.query.bool.filter.map((f: any) => {
        if (f.term) {
          return { type: 'term', field: Object.keys(f.term)[0], value: Object.values(f.term)[0] };
        } else if (f.terms) {
          return { type: 'terms', field: Object.keys(f.terms)[0], values: Object.values(f.terms)[0] };
        }
        return { type: 'filter', filter: Object.keys(f)[0] };
      });
    }


    // CRITICAL FIX: Catch too_many_nested_clauses error and retry with vector-only
    let initialResponse: any;
    try {
      initialResponse = await request(`/${CHUNKS_INDEX}/_search?scroll=1m`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
    } catch (error: any) {
      const errorMessage = error.message || String(error);
      if (errorMessage.includes('too_many_nested_clauses')) {
        logger.warn('🔄 too_many_nested_clauses detected in exhaustive search, retrying with vector-only');

        // Build vector-only query (no full-text clauses to avoid rewrite)
        const vectorOnlyBody = {
          size: body.size,
          query: {
            bool: {
              filter: body.query.bool.filter,
              should: [buildVectorClause(queryVector, body.size)],
              minimum_should_match: 1
            }
          },
          ...(body.min_score ? { min_score: body.min_score } : {})
        };

        // Retry once with vector-only
        try {
          initialResponse = await request(`/${CHUNKS_INDEX}/_search?scroll=1m`, {
            method: 'POST',
            body: JSON.stringify(vectorOnlyBody)
          });
          logger.info('✅ Vector-only retry succeeded');
        } catch (retryError) {
          logger.error('❌ Vector-only retry also failed:', retryError);
          throw error; // Throw original error
        }
      } else {
        throw error; // Re-throw if not the specific error
      }
    }

    // Log raw hits header for debugging (total and max_score)
    const exhaustiveHitsHeader = {
      total: initialResponse.hits?.total,
      max_score: initialResponse.hits?.max_score,
      hitsReturned: initialResponse.hits?.hits?.length || 0
    };
    logger.info(`📊 OpenSearch hits header (exhaustive initial batch): ${JSON.stringify(exhaustiveHitsHeader)}`);

    const scrollId = initialResponse._scroll_id;
    const allResults: SearchResult[] = [];

    // Process initial batch
    if (initialResponse.hits?.hits) {
      const batch = initialResponse.hits.hits.map((hit: any) => ({
        _id: hit._id, // OpenSearch document ID for deduplication
        chunk_id: hit._source.chunk_id,
        doc_id: hit._source.doc_id,
        tenant_id: hit._source.tenant_id,
        original_file_name: hit._source.original_file_name,
        // s3_url excluded (huge expiring pre-signed URL — regenerated from s3_key server-side)
        // s3_key kept: needed by documentRoutes to generate fresh signed URLs for PDF viewing
        s3_key: hit._source.s3_key,
        text: hit._source.text,
        page_start: hit._source.page_start,
        page_end: hit._source.page_end,
        page_number: hit._source.page_number,
        section_title: hit._source.section_title,
        clause_number: hit._source.clause_number,
        source_context: hit._source.source_context,
        // start_index, end_index, model_version excluded from _source
        created_at: hit._source.created_at,
        score: hit._score,
        judiciary: hit._source.judiciary,
        parties: hit._source.parties,
        dates: hit._source.dates,
        jurisdictions: hit._source.jurisdictions,
        case_names: hit._source.case_names,
        topics: hit._source.topics,
        case_numbers: hit._source.case_numbers,
        language: hit._source.language,
        ...(options.includeMetadata && { metadata: hit._source })
      }));
      allResults.push(...batch);
    }

    // Continue scrolling until we have all results or hit the limit
    let hasMore = initialResponse.hits?.hits?.length === body.size;
    while (hasMore && allResults.length < maxExhaustiveResults && scrollId) {
      const scrollResponse = await request(`/_search/scroll`, {
        method: 'POST',
        body: JSON.stringify({
          scroll: '1m',
          scroll_id: scrollId
        })
      });

      if (scrollResponse.hits?.hits && scrollResponse.hits.hits.length > 0) {
        const batch = scrollResponse.hits.hits.map((hit: any) => ({
          _id: hit._id, // OpenSearch document ID for deduplication
          chunk_id: hit._source.chunk_id,
          doc_id: hit._source.doc_id,
          tenant_id: hit._source.tenant_id,
          original_file_name: hit._source.original_file_name,
          s3_url: hit._source.s3_url,
          s3_key: hit._source.s3_key,
          text: hit._source.text,
          page_start: hit._source.page_start,
          page_end: hit._source.page_end,
          page_number: hit._source.page_number,
          section_title: hit._source.section_title,
          clause_number: hit._source.clause_number,
          source_context: hit._source.source_context,
          start_index: hit._source.start_index,
          end_index: hit._source.end_index,
          model_version: hit._source.model_version,
          created_at: hit._source.created_at,
          score: hit._score,
          judiciary: hit._source.judiciary,
          parties: hit._source.parties,
          dates: hit._source.dates,
          jurisdictions: hit._source.jurisdictions,
          case_names: hit._source.case_names,
          topics: hit._source.topics,
          case_numbers: hit._source.case_numbers,
          language: hit._source.language,
          ...(options.includeMetadata && { metadata: hit._source })
        }));
        allResults.push(...batch);
        hasMore = scrollResponse.hits.hits.length === body.size;
      } else {
        hasMore = false;
      }
    }

    // Clear scroll context
    if (scrollId) {
      try {
        await request(`/_search/scroll`, {
          method: 'DELETE',
          body: JSON.stringify({ scroll_id: [scrollId] })
        });
      } catch (error) {
        logger.warn('Failed to clear scroll context:', error);
      }
    }

    // Limit to maxExhaustiveResults
    const limitedResults = allResults.slice(0, maxExhaustiveResults);

    // ✅ Log exhaustive search results
    logger.info('📊 Exhaustive search results collected:', {
      totalResults: allResults.length,
      limitedResults: limitedResults.length,
      maxExhaustiveResults,
      queryText: queryText.substring(0, 100),
      querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
      sampleChunkIds: limitedResults.slice(0, 3).map(r => r.chunk_id).filter(Boolean)
    });

    // ✅ CRITICAL: Log warning if no results found
    if (limitedResults.length === 0) {
      logger.warn('⚠️ Exhaustive search returned 0 chunks!', {
        totalResults: allResults.length,
        queryText: queryText.substring(0, 200),
        querySpec: {
          query_text: options.querySpec?.query_text?.substring(0, 200) || 'MISSING',
          exactIdentifiers: options.querySpec?.exactIdentifiers,
          parties: options.querySpec?.parties,
          docTypes: options.querySpec?.filters?.doc_types
        },
        searchOptions: {
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore
        }
      });
    }

    // Apply file extension filter if specified
    let results = limitedResults;
    if (options.querySpec?.filters?.file_extensions && options.querySpec.filters.file_extensions.length > 0) {
      const allowedExtensions = options.querySpec.filters.file_extensions.map(ext => ext.toLowerCase());
      results = results.filter((result: any) => {
        if (!result.original_file_name) return false;
        const fileName = result.original_file_name.toLowerCase();
        const fileExtension = fileName.split('.').pop()?.toLowerCase();
        return fileExtension && allowedExtensions.includes(fileExtension);
      });
    }

    // Apply document type filter post-search
    if (options.querySpec?.filters?.doc_types && options.querySpec.filters.doc_types.length > 0) {
      const allowedDocTypes = options.querySpec.filters.doc_types.map(t => t.toLowerCase());
      results = results.filter((result: any) => {
        const fileName = (result.original_file_name || '').toLowerCase();
        const text = (result.text || '').toLowerCase();

        return allowedDocTypes.some(docType => {
          const keywords: Record<string, string[]> = {
            'invoice': ['invoice', 'inv-', 'inv_'],
            'shipping_document': ['shipping', 'shipment', 'delivery', 'packing list', 'bill of lading'],
            'purchase_order': ['purchase order', 'po-', 'po_', 'p.o.'],
            'receipt': ['receipt', 'rec-', 'rec_'],
            'bill': ['bill', 'billing'],
            'statement': ['statement', 'stmt'],
            'report': ['report', 'rpt'],
            'memo': ['memo', 'memorandum'],
            'letter': ['letter'],
            'email': ['email', 'e-mail'],
            'contract': ['contract', 'agreement'],
            'agreement': ['agreement', 'contract'],
            'order': ['order', 'court order'],
            'judgment': ['judgment', 'judgement'],
            'case_law': ['case', 'law', 'legal'],
          };

          const typeKeywords = keywords[docType] || [docType];
          return typeKeywords.some(keyword => fileName.includes(keyword) || text.includes(keyword));
        });
      });
    }

    // Apply document date filtering
    results = filterByDocumentDates(results, options.querySpec?.date_range);

    const docIdSample = Array.from(new Set(results.map(r => r.doc_id).filter(Boolean))).slice(0, 5);
    const chunkIdSample = results.map(r => r.chunk_id).filter(Boolean).slice(0, 5);

    logger.info('✅ Exhaustive search complete:', {
      totalRetrieved: allResults.length,
      finalResults: results.length,
      maxLimit: maxExhaustiveResults,
      docIdSample,
      chunkIdSample
    });

    return results;
  } catch (error: any) {
    logger.error('❌ Exhaustive search failed:', error);
    // Fallback to regular hybrid search
    logger.info('⚠️ Falling back to regular hybrid search');
    return await searchChunksHybrid(queryVector, queryText, options);
  }
}

/**
 * Deterministic search using ONLY filters (no vector similarity)
 * For "ALL invoices with PO X" queries - guarantees completeness
 * Uses scroll API to retrieve ALL matching documents
 */
export async function searchChunksDeterministic(
  querySpec: import('../types/queryTransformation').QuerySpec,
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const maxResults = parseInt(process.env.MAX_DETERMINISTIC_RESULTS || '10000', 10);

  try {
    console.log('🎯 Starting DETERMINISTIC search (filter-based, no vector similarity)');

    // Phase 0: Log clause prediction before building query
    const identifiersCount = querySpec.exactIdentifiers?.length || 0;
    const partiesCount = querySpec.parties?.length || 0;
    const estimatedBaseClauses = 1; // base query structure
    const estimatedEntityClauses = identifiersCount + partiesCount;
    const estimatedFilterClauses = 2; // tenant + docId (estimated)
    const predictedClauseCount = estimatedBaseClauses + estimatedEntityClauses + estimatedFilterClauses;

    logger.info('📊 Clause prediction (deterministic):', {
      requestType: 'deterministic',
      predictedClauseCount,
      identifiersCountUsed: identifiersCount,
      partiesCountUsed: partiesCount,
      estimatedBaseClauses,
      estimatedEntityClauses,
      estimatedFilterClauses,
      querySpecFlags: {
        disableQueryExpansion: querySpec.retrievalCharacteristics?.disableQueryExpansion,
        useShouldClause: querySpec.retrievalCharacteristics?.useShouldClause,
        useDeterministicMode: querySpec.retrievalCharacteristics?.useDeterministicMode,
        partiesInMust: querySpec.retrievalCharacteristics?.partiesInMust,
        identifiersInMust: querySpec.retrievalCharacteristics?.identifiersInMust,
        minimumShouldMatch: querySpec.retrievalCharacteristics?.minimumShouldMatch
      },
      fallbackModeUsed: false // Will be updated in Phase 2
    });

    logger.info('🎯 Starting DETERMINISTIC search:', {
      query: querySpec.query_text?.substring(0, 100),
      hasParties: partiesCount > 0,
      hasExactIdentifiers: identifiersCount > 0,
      exactIdentifiers: querySpec.exactIdentifiers || [],
      docTypes: querySpec.filters?.doc_types || [],
      useShouldClause: querySpec.retrievalCharacteristics?.useShouldClause,
      minimumShouldMatch: querySpec.retrievalCharacteristics?.minimumShouldMatch
    });

    // Build MUST filters (deterministic, no scoring)
    const mustFilters: any[] = [];

    // 1. Tenant filter removed - field doesn't exist in OpenSearch index

    // 2. Doc ID filter (if specified)
    const effectiveDocId = querySpec.doc_refs && querySpec.doc_refs.length > 0
      ? querySpec.doc_refs[0]
      : options.docId;

    if (effectiveDocId) {
      if (querySpec.doc_refs && querySpec.doc_refs.length > 1) {
        mustFilters.push({ terms: { doc_id: querySpec.doc_refs } });
      } else {
        mustFilters.push({ term: { doc_id: effectiveDocId } });
      }
    }

    // 3-5. Build query structure based on flags (parties and identifiers)
    const rc = querySpec.retrievalCharacteristics;
    const useShouldClause = rc?.useShouldClause !== false; // Default to true
    const partiesInMust = rc?.partiesInMust === true;
    const identifiersInMust = rc?.identifiersInMust === true;
    const minimumShouldMatch = rc?.minimumShouldMatch || 1;

    // Build party clauses
    // Limit parties to prevent clause overflow
    const partyClauses: any[] = [];
    if (querySpec.parties && querySpec.parties.length > 0) {
      const maxParties = Math.min(querySpec.parties.length, MAX_ENTITIES_PER_QUERY);
      const parties = querySpec.parties.slice(0, maxParties);

      if (querySpec.parties.length > maxParties) {
        logger.warn(`⚠️ Too many parties (${querySpec.parties.length}), limiting to ${maxParties} to prevent clause overflow`);
      }

      // If too many parties, use terms query instead
      if (parties.length > 100) {
        partyClauses.push({
          terms: {
            parties: parties
          }
        });
      } else {
        parties.forEach(party => {
          partyClauses.push({
            match_phrase: {
              parties: {
                query: party,
                slop: 0
              }
            }
          });
        });
      }
    }

    // Build identifier clauses
    // Limit identifiers to prevent clause overflow
    const identifierClauses: any[] = [];
    if (querySpec.exactIdentifiers && querySpec.exactIdentifiers.length > 0) {
      const maxIdentifiers = Math.min(querySpec.exactIdentifiers.length, MAX_ENTITIES_PER_QUERY);
      const identifiers = querySpec.exactIdentifiers.slice(0, maxIdentifiers);

      if (querySpec.exactIdentifiers.length > maxIdentifiers) {
        logger.warn(`⚠️ Too many identifiers (${querySpec.exactIdentifiers.length}), limiting to ${maxIdentifiers} to prevent clause overflow`);
      }

      // If too many identifiers, use multi_match instead
      if (identifiers.length > 100) {
        identifierClauses.push({
          multi_match: {
            query: identifiers.join(' '),
            fields: ['text^2'],
            type: 'phrase',
            operator: 'or'
          }
        });
      } else {
        identifiers.forEach(identifier => {
          identifierClauses.push({
            match_phrase: {
              text: {
                query: identifier,
                slop: 0  // No word reordering allowed
              }
            }
          });
        });
      }

      logger.info('🎯 Adding exact identifier filters:', {
        identifiers: identifiers,
        identifierCount: identifiers.length,
        originalCount: querySpec.exactIdentifiers.length
      });
      console.log('🎯 Adding exact identifier filters:', identifiers);
    }

    // 4. Date range filter will be handled in final query building (to separate required vs flexible filters)

    // Calculate required filters that will be added later
    // tenant_id filter removed - field doesn't exist in OpenSearch index
    const requiredFiltersCount = (effectiveDocId ? 1 : 0) + (querySpec.date_range ? 1 : 0);

    // Calculate total clause count BEFORE building nested structures
    // Account for:
    // - Existing mustFilters (each counts as 1, but may contain nested bool which adds more)
    // - Party clauses (will be wrapped in nested bool, so +1 for wrapper)
    // - Identifier clauses (will be wrapped in nested bool, so +1 for wrapper)
    // - Required filters (tenant, doc_id, date)
    // - Nested bool wrappers (each nested bool.should counts as 1 additional clause)
    const partyClauseCount = partyClauses.length;
    const identifierClauseCount = identifierClauses.length;
    const existingMustFilterCount = mustFilters.length;

    // Estimate nested structure overhead:
    // - If useShouldClause: 2 nested bool wrappers (inner + outer) = +2 clauses
    // - If not useShouldClause: 1-2 bool wrappers depending on structure = +1-2 clauses
    const nestedWrapperOverhead = useShouldClause ? 2 : (partyClauses.length > 0 && identifierClauses.length > 0 ? 2 : 1);

    const totalEstimatedClauses =
      existingMustFilterCount +
      partyClauseCount +
      identifierClauseCount +
      nestedWrapperOverhead +
      requiredFiltersCount;

    // Limit clauses BEFORE building nested structures to ensure we never exceed 1024
    if (totalEstimatedClauses > MAX_OPENSEARCH_CLAUSES) {
      logger.warn(`⚠️ Estimated clause count (${totalEstimatedClauses}) exceeds OpenSearch limit (${MAX_OPENSEARCH_CLAUSES}), limiting clauses...`);

      // Calculate safe limits (reserve space for wrappers and required filters)
      const reservedForWrappers = nestedWrapperOverhead;
      const reservedForRequired = requiredFiltersCount;
      const reservedForExisting = existingMustFilterCount;
      const availableForEntities = MAX_OPENSEARCH_CLAUSES - reservedForWrappers - reservedForRequired - reservedForExisting;

      // Split available space between parties and identifiers
      const maxEntitiesPerType = Math.floor(availableForEntities / 2);

      // Limit parties
      if (partyClauseCount > maxEntitiesPerType) {
        const limitedParties = querySpec.parties?.slice(0, maxEntitiesPerType) || [];
        partyClauses.length = 0;
        if (limitedParties.length > 100) {
          // Use terms query for large sets (counts as 1 clause)
          partyClauses.push({
            terms: {
              parties: limitedParties
            }
          });
        } else {
          // Use individual match_phrase for smaller sets
          limitedParties.forEach(party => {
            partyClauses.push({
              match_phrase: {
                parties: {
                  query: party,
                  slop: 0
                }
              }
            });
          });
        }
        logger.warn(`⚠️ Limited parties to ${partyClauses.length} clauses (from ${partyClauseCount}) to prevent exceeding ${MAX_OPENSEARCH_CLAUSES} clause limit`);
      }

      // Limit identifiers
      if (identifierClauseCount > maxEntitiesPerType) {
        const limitedIdentifiers = querySpec.exactIdentifiers?.slice(0, maxEntitiesPerType) || [];
        identifierClauses.length = 0;
        if (limitedIdentifiers.length > 100) {
          // Use multi_match for large sets (counts as 1 clause)
          identifierClauses.push({
            multi_match: {
              query: limitedIdentifiers.join(' '),
              fields: ['text^2'],
              type: 'phrase',
              operator: 'or'
            }
          });
        } else {
          // Use individual match_phrase for smaller sets
          limitedIdentifiers.forEach(identifier => {
            identifierClauses.push({
              match_phrase: {
                text: {
                  query: identifier,
                  slop: 0
                }
              }
            });
          });
        }
        logger.warn(`⚠️ Limited identifiers to ${identifierClauses.length} clauses (from ${identifierClauseCount}) to prevent exceeding ${MAX_OPENSEARCH_CLAUSES} clause limit`);
      }
    }

    // Build query structure based on flags
    if (useShouldClause && (partyClauses.length > 0 || identifierClauses.length > 0)) {
      // Use should clause with minimum_should_match (flexible matching)
      const shouldClauses: any[] = [];

      // Combine parties and identifiers in a nested should clause
      if (partyClauses.length > 0 || identifierClauses.length > 0) {
        const combinedShould: any[] = [];
        if (partyClauses.length > 0) {
          combinedShould.push(...partyClauses);
        }
        if (identifierClauses.length > 0) {
          combinedShould.push(...identifierClauses);
        }

        // Create nested bool.should structure matching the example
        shouldClauses.push({
          bool: {
            should: combinedShould,
            minimum_should_match: minimumShouldMatch
          }
        });
      }

      // Wrap in outer should clause
      mustFilters.push({
        bool: {
          should: shouldClauses,
          minimum_should_match: 1
        }
      });
    } else {
      // Use must clauses (strict matching)
      if (partiesInMust && partyClauses.length > 0) {
        mustFilters.push({
          bool: {
            must: partyClauses
          }
        });
      } else if (partyClauses.length > 0) {
        // Add parties to should if not in must
        mustFilters.push({
          bool: {
            should: partyClauses,
            minimum_should_match: 1
          }
        });
      }

      if (identifiersInMust && identifierClauses.length > 0) {
        mustFilters.push({
          bool: {
            must: identifierClauses
          }
        });
      } else if (identifierClauses.length > 0) {
        // Add identifiers to should if not in must
        mustFilters.push({
          bool: {
            should: identifierClauses,
            minimum_should_match: 1
          }
        });
      }
    }

    if (querySpec.exactIdentifiers && querySpec.exactIdentifiers.length === 0) {
      logger.warn('⚠️ No exact identifiers available for deterministic search filter');
      console.log('⚠️ No exact identifiers available for deterministic search filter');
    }

    // If no filters, we can't do deterministic search (would return everything)
    if (mustFilters.length === 0) {
      logger.warn('⚠️ No filters available for deterministic search, falling back to exhaustive');
      // Fallback: use exhaustive search with vector similarity
      const embeddingResult = await embed(querySpec.query_text);
      const queryVector = Array.isArray(embeddingResult)
        ? embeddingResult[0].vector
        : embeddingResult.vector;
      return await searchChunksExhaustive(queryVector, querySpec.query_text, options);
    }

    // Build query structure: Use should at top level if useShouldClause is true
    // Separate required filters (doc_id) from flexible filters (parties, identifiers)
    const requiredFilters: any[] = [];
    // tenant_id filter removed - field doesn't exist in OpenSearch index
    if (effectiveDocId) {
      if (querySpec.doc_refs && querySpec.doc_refs.length > 1) {
        requiredFilters.push({ terms: { doc_id: querySpec.doc_refs } });
      } else {
        requiredFilters.push({ term: { doc_id: effectiveDocId } });
      }
    }

    // Date range filters are also required
    if (querySpec.date_range) {
      const dateFilters = buildQuerySpecFilters({ ...querySpec, parties: undefined });
      requiredFilters.push(...dateFilters.filter(f => f.script));
    }

    // Phase 3: Build flat query structure (no nested bool wrappers)
    let finalQuery: any;

    // Build flat should clauses for boosting (max 50)
    const flatShouldClauses: any[] = [];
    const maxShouldForBoosting = 50; // Limit should clauses for boosting

    if (useShouldClause && (partyClauses.length > 0 || identifierClauses.length > 0)) {
      // Phase 3: Build flat should list instead of nested structure
      if (partyClauses.length > 0) {
        // Add parties to should (for boosting, not strict requirement)
        if (!partiesInMust) {
          flatShouldClauses.push(...partyClauses.slice(0, maxShouldForBoosting));
        }
      }
      if (identifierClauses.length > 0) {
        // Add identifiers to should (for boosting, not strict requirement)
        if (!identifiersInMust) {
          const remainingBudget = maxShouldForBoosting - flatShouldClauses.length;
          flatShouldClauses.push(...identifierClauses.slice(0, remainingBudget));
        }
      }

      // Apply hard cap
      if (flatShouldClauses.length > maxShouldForBoosting) {
        flatShouldClauses.length = maxShouldForBoosting;
        logger.warn(`⚠️ Limited should clauses to ${maxShouldForBoosting} for boosting`);
      }
    }

    // Phase 3: Build flat structure: filter for constraints, must for strict matches, should for boosting
    const boolQuery: any = {};

    // Use filter for required constraints (docId, date_range)
    if (requiredFilters.length > 0) {
      boolQuery.filter = requiredFilters;
    }

    // Use must for strict matches (if partiesInMust or identifiersInMust)
    const strictMustClauses: any[] = [];
    if (partiesInMust && partyClauses.length > 0) {
      strictMustClauses.push(...partyClauses);
    }
    if (identifiersInMust && identifierClauses.length > 0) {
      strictMustClauses.push(...identifierClauses);
    }
    if (strictMustClauses.length > 0) {
      boolQuery.must = strictMustClauses;
    }

    // Use should for boosting (flexible matching)
    if (flatShouldClauses.length > 0) {
      boolQuery.should = flatShouldClauses;
      boolQuery.minimum_should_match = strictMustClauses.length > 0 ? 0 : minimumShouldMatch;
    }

    // If no should clauses and no strict must, use must filters
    if (flatShouldClauses.length === 0 && strictMustClauses.length === 0) {
      // Use must clauses (strict matching) - combine all filters
      const allMustFilters = [...requiredFilters, ...mustFilters];
      boolQuery.must = allMustFilters;
      delete boolQuery.filter; // Already in must
    }

    finalQuery = {
      bool: boolQuery
    };

    // Phase 0: Log actual clause count after building query
    // Phase 2: Check clause count and apply fallback if needed
    let actualClauseCount = countClausesInQuery(finalQuery);
    let fallbackModeUsed = false;
    let fallbackMode: string | null = null;

    if (actualClauseCount > MAX_SAFE_CLAUSES) {
      logger.warn(`⚠️ Deterministic query has ${actualClauseCount} clauses, exceeding safe limit of ${MAX_SAFE_CLAUSES}. Applying fallback...`);
      fallbackModeUsed = true;

      // Fallback: Single multi_match + filters (deterministic doesn't use vectors)
      fallbackMode = 'single-multi-match';
      logger.info('🔄 Fallback: Using single multi_match with filters');

      // Collect all identifiers and parties for single multi_match
      const allTerms: string[] = [];
      if (querySpec.exactIdentifiers) {
        allTerms.push(...querySpec.exactIdentifiers.slice(0, 100));
      }
      if (querySpec.parties) {
        allTerms.push(...querySpec.parties.slice(0, 100));
      }
      if (querySpec.query_text) {
        allTerms.push(querySpec.query_text);
      }

      const combinedQuery = allTerms.join(' ');

      // Build fallback query with only required filters and single multi_match
      finalQuery = {
        bool: {
          must: requiredFilters.length > 0 ? requiredFilters : undefined,
          should: [{
            multi_match: {
              query: combinedQuery,
              fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5', 'parties^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO'
            }
          }],
          minimum_should_match: requiredFilters.length > 0 ? 0 : 1
        }
      };

      actualClauseCount = countClausesInQuery(finalQuery);
      logger.info(`🔄 Fallback applied: Reduced to ${actualClauseCount} clauses (single multi_match)`);
    }

    logger.info('📊 Actual clause count (deterministic):', {
      requestType: 'deterministic',
      actualClauseCount,
      predictedClauseCount,
      difference: actualClauseCount - predictedClauseCount,
      queryStructure: {
        hasMust: !!finalQuery.bool?.must,
        mustCount: finalQuery.bool?.must?.length || 0,
        hasShould: !!finalQuery.bool?.should,
        shouldCount: finalQuery.bool?.should?.length || 0,
        hasFilter: !!finalQuery.bool?.filter,
        filterCount: finalQuery.bool?.filter?.length || 0
      },
      fallbackModeUsed,
      fallbackMode
    });

    // Final validation: Count actual clauses in the final query
    if (actualClauseCount > MAX_OPENSEARCH_CLAUSES) {
      logger.error(`❌ Final query has ${actualClauseCount} clauses, exceeding OpenSearch limit of ${MAX_OPENSEARCH_CLAUSES}`);
      logger.warn('⚠️ Applying emergency clause reduction...');

      // Emergency fallback: Simplify query structure
      // Keep only top clauses and use terms/multi_match for the rest
      if (finalQuery.bool?.should) {
        const shouldClauses = finalQuery.bool.should;
        if (Array.isArray(shouldClauses) && shouldClauses.length > 0) {
          // Find the nested bool.should with combinedShould
          for (const clause of shouldClauses) {
            if (clause.bool?.should && Array.isArray(clause.bool.should)) {
              const combinedShould = clause.bool.should;
              if (combinedShould.length > MAX_OPENSEARCH_CLAUSES - 10) {
                // Extract values and use terms/multi_match
                const partyValues: string[] = [];
                const identifierValues: string[] = [];

                for (const subClause of combinedShould) {
                  if (subClause.match_phrase?.parties) {
                    const query = subClause.match_phrase.parties;
                    const value = typeof query === 'string' ? query : query?.query || '';
                    if (value) partyValues.push(value);
                  } else if (subClause.match_phrase?.text) {
                    const query = subClause.match_phrase.text;
                    const value = typeof query === 'string' ? query : query?.query || '';
                    if (value) identifierValues.push(value);
                  }
                }

                // Replace with efficient queries
                clause.bool.should = [];
                if (partyValues.length > 0) {
                  clause.bool.should.push({
                    terms: { parties: partyValues.slice(0, 1000) }
                  });
                }
                if (identifierValues.length > 0) {
                  clause.bool.should.push({
                    multi_match: {
                      query: identifierValues.slice(0, 1000).join(' '),
                      fields: ['text^2'],
                      type: 'phrase',
                      operator: 'or'
                    }
                  });
                }
              }
            }
          }
        }
      }

      // If no should clauses (must-only), try limiting must clauses directly
      if ((!finalQuery.bool?.should || finalQuery.bool.should.length === 0) && Array.isArray(finalQuery.bool?.must)) {
        const availableForMust = Math.max(1, MAX_OPENSEARCH_CLAUSES - requiredFilters.length);
        finalQuery.bool.must = limitClausesToMax(finalQuery.bool.must, availableForMust, true);
      }

      // Re-count after simplification
      const newClauseCount = countClausesInQuery(finalQuery);
      logger.warn(`⚠️ Simplified query to ${newClauseCount} clauses`);

      if (newClauseCount > MAX_OPENSEARCH_CLAUSES) {
        logger.warn(`⚠️ Emergency reduction still above limit (${newClauseCount}). Applying minimal fallback aggregation...`);

        // Gather values from current finalQuery to build a compact fallback
        const partyValues: string[] = [];
        const identifierValues: string[] = [];

        const gatherValues = (clause: any) => {
          if (!clause || typeof clause !== 'object') return;
          if (clause.match_phrase?.parties) {
            const query = clause.match_phrase.parties;
            const value = typeof query === 'string' ? query : query?.query || '';
            if (value) partyValues.push(value);
          } else if (clause.match_phrase?.text) {
            const query = clause.match_phrase.text;
            const value = typeof query === 'string' ? query : query?.query || '';
            if (value) identifierValues.push(value);
          } else if (clause.terms?.parties && Array.isArray(clause.terms.parties)) {
            partyValues.push(...clause.terms.parties);
          } else if (clause.multi_match?.query && Array.isArray(clause.multi_match?.fields)) {
            // multi_match with text^2 is for identifiers; split words
            const words = String(clause.multi_match.query).split(/\s+/).filter(Boolean);
            identifierValues.push(...words);
          } else if (clause.bool) {
            const b = clause.bool;
            ['must', 'should', 'filter', 'must_not'].forEach((key) => {
              if (Array.isArray((b as any)[key])) {
                (b as any)[key].forEach((sub: any) => gatherValues(sub));
              }
            });
          }
        };

        if (Array.isArray(finalQuery.bool?.must)) {
          finalQuery.bool.must.forEach((c: any) => gatherValues(c));
        }
        if (Array.isArray(finalQuery.bool?.should)) {
          finalQuery.bool.should.forEach((c: any) => gatherValues(c));
        }

        // Deduplicate and cap
        const uniq = <T,>(arr: T[]) => Array.from(new Set(arr));
        const compactParties = uniq(partyValues).slice(0, 1000);
        const compactIdentifiers = uniq(identifierValues).slice(0, 1000);

        const fallbackShould: any[] = [];
        if (compactParties.length > 0) {
          fallbackShould.push({ terms: { parties: compactParties } });
        }
        if (compactIdentifiers.length > 0) {
          fallbackShould.push({
            multi_match: {
              query: compactIdentifiers.join(' '),
              fields: ['text^2'],
              type: 'phrase',
              operator: 'or'
            }
          });
        }

        finalQuery = {
          bool: {
            must: requiredFilters,
            should: fallbackShould.length > 0 ? fallbackShould : undefined,
            minimum_should_match: fallbackShould.length > 0 ? 1 : undefined
          }
        };

        actualClauseCount = countClausesInQuery(finalQuery);

        if (actualClauseCount > MAX_OPENSEARCH_CLAUSES) {
          throw new Error(`Cannot reduce query below ${MAX_OPENSEARCH_CLAUSES} clauses. Current: ${actualClauseCount}. Please reduce parties/identifiers in query.`);
        }
      } else {
        actualClauseCount = newClauseCount;
      }
    }

    const body = {
      size: 1000, // Scroll batch size
      query: finalQuery,
      sort: [
        { created_at: { order: 'asc' } },
        { _id: { order: 'asc' } }
      ]
    };

    // Log detailed QuerySpec information
    logger.debug('📋 QuerySpec for deterministic search:', {
      queryText: querySpec.query_text?.substring(0, 200),
      intent: querySpec.intent,
      parties: querySpec.parties || [],
      exactCodes: querySpec.retrievalCharacteristics?.hasExactCodes || [],
      docTypes: querySpec.filters?.doc_types || [],
      dateRange: querySpec.date_range || null,
      tenantId: options.tenantId,
      docId: effectiveDocId,
      useDeterministicMode: querySpec.retrievalCharacteristics?.useDeterministicMode
    });

    // Log the OpenSearch query body (without embedding/vector fields - there are none in deterministic mode)
    const loggableBody = {
      size: body.size,
      query: {
        bool: {
          must: mustFilters.map((filter: any) => {
            // Remove any vector/embedding fields if they exist (they shouldn't in deterministic mode)
            const cleaned = JSON.parse(JSON.stringify(filter));
            // Log filter type and key fields
            if (cleaned.term) {
              return { type: 'term', field: Object.keys(cleaned.term)[0], value: Object.values(cleaned.term)[0] };
            } else if (cleaned.terms) {
              return { type: 'terms', field: Object.keys(cleaned.terms)[0], values: Object.values(cleaned.terms)[0] };
            } else if (cleaned.script) {
              return { type: 'script', description: 'date_range_filter' };
            } else if (cleaned.bool) {
              return { type: 'bool', description: 'exact_code_match', shouldCount: cleaned.bool.should?.length || 0 };
            }
            return { type: 'unknown', filter: cleaned };
          })
        }
      },
      sort: body.sort
    };


    logger.info('🔍 Deterministic search query summary:', {
      mustFilters: mustFilters.length,
      batchSize: body.size,
      maxResults,
      filterTypes: mustFilters.map((f: any) => {
        if (f.term) return `term:${Object.keys(f.term)[0]}`;
        if (f.terms) return `terms:${Object.keys(f.terms)[0]}`;
        if (f.script) return 'script:date_range';
        if (f.bool) return 'bool:exact_codes';
        return 'unknown';
      }).join(', ')
    });

    // Phase 0: Log final clause count before sending to OpenSearch
    // Phase 2: Emergency final check - force fallback if > 1000 clauses
    let finalClauseCount = countClausesInQuery(body.query);
    let emergencyFallbackApplied = false;

    if (finalClauseCount > 1000) {
      logger.error(`🚨 Emergency: Final deterministic query has ${finalClauseCount} clauses (> 1000), forcing minimal fallback`);
      emergencyFallbackApplied = true;

      // Emergency fallback: Minimal query with only required filters
      // Collect all identifiers and parties for single multi_match
      const allTerms: string[] = [];
      if (querySpec.exactIdentifiers) {
        allTerms.push(...querySpec.exactIdentifiers.slice(0, 50));
      }
      if (querySpec.parties) {
        allTerms.push(...querySpec.parties.slice(0, 50));
      }
      if (querySpec.query_text) {
        allTerms.push(querySpec.query_text);
      }

      const combinedQuery = allTerms.join(' ');

      body.query = {
        bool: {
          must: requiredFilters.length > 0 ? requiredFilters : undefined,
          should: combinedQuery ? [{
            multi_match: {
              query: combinedQuery,
              fields: [`${TEXT_FIELD}^2`, 'doc_id^1.5', 'parties^1.5'],
              type: 'best_fields',
              fuzziness: 'AUTO'
            }
          }] : undefined,
          minimum_should_match: requiredFilters.length > 0 ? 0 : 1
        }
      };

      finalClauseCount = countClausesInQuery(body.query);
      logger.warn(`🔄 Emergency fallback applied: Reduced to ${finalClauseCount} clauses`);
    }

    logger.info('📊 Final clause count before OpenSearch request (deterministic):', {
      requestType: 'deterministic',
      finalClauseCount,
      fallbackModeUsed: emergencyFallbackApplied,
      emergencyFallbackApplied
    });

    // CRITICAL FIX: Catch too_many_nested_clauses error and retry with minimal query
    let initialResponse: any;
    try {
      initialResponse = await request(`/${CHUNKS_INDEX}/_search?scroll=1m`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
    } catch (error: any) {
      const errorMessage = error.message || String(error);
      if (errorMessage.includes('too_many_nested_clauses')) {
        logger.warn('🔄 too_many_nested_clauses detected in deterministic search, retrying with scoring query');

        // Extract required filters
        const requiredFilters = body.query.bool.must?.filter((f: any) =>
          f.term || f.terms || f.script
        ) || body.query.bool.filter || [];

        // Try vector-only + filters first (preferred)
        let retryBody: any;
        try {
          // Generate embedding for vector search
          const embeddingResult = await embed(querySpec.query_text);
          const queryVector = Array.isArray(embeddingResult)
            ? embeddingResult[0].vector
            : embeddingResult.vector;

          retryBody = {
            size: body.size,
            query: {
              bool: {
                filter: requiredFilters,
                should: [buildVectorClause(queryVector, body.size)],
                minimum_should_match: 1
              }
            },
            sort: body.sort
          };

          logger.info('🔄 Retrying with vector-only + filters');
        } catch (embedError) {
          // If embedding fails, use multi_match fallback
          logger.warn('⚠️ Could not generate embedding, using multi_match fallback');

          const queryText = querySpec.query_text || '';
          const tokenCount = queryText.trim().split(/\s+/).length;
          const isRewriteRisk = tokenCount > 20 || queryText.length > 120;

          retryBody = {
            size: body.size,
            query: {
              bool: {
                filter: requiredFilters,
                should: [{
                  multi_match: {
                    query: queryText,
                    fields: [`${TEXT_FIELD}^3`, 'doc_id^1.5'],
                    type: 'best_fields',
                    operator: 'and',
                    auto_generate_synonyms_phrase_query: false  // Prevents synonym expansion rewrite
                  }
                }],
                minimum_should_match: 1
              }
            },
            sort: body.sort
          };
        }

        // Retry once with scoring query
        try {
          initialResponse = await request(`/${CHUNKS_INDEX}/_search?scroll=1m`, {
            method: 'POST',
            body: JSON.stringify(retryBody)
          });
          logger.info('✅ Scoring query retry succeeded');
        } catch (retryError) {
          logger.error('❌ Scoring query retry also failed:', retryError);
          throw error; // Throw original error
        }
      } else {
        throw error; // Re-throw if not the specific error
      }
    }

    // Log OpenSearch response details
    const totalHits = initialResponse.hits?.total?.value || initialResponse.hits?.total || 0;
    const hitsReturned = initialResponse.hits?.hits?.length || 0;
    logger.info('📡 OpenSearch deterministic search response:', {
      totalHits,
      hitsReturned,
      scrollId: initialResponse._scroll_id ? 'present' : 'missing',
      took: initialResponse.took,
      timedOut: initialResponse.timed_out || false
    });
    console.log('📡 OpenSearch deterministic search response:', {
      totalHits,
      hitsReturned,
      scrollId: initialResponse._scroll_id ? 'present' : 'missing',
      took: initialResponse.took,
      timedOut: initialResponse.timed_out || false
    });

    const scrollId = initialResponse._scroll_id;
    const allResults: SearchResult[] = [];

    // Helper to map hits to SearchResult
    const mapHitsToResults = (hits: any[]): SearchResult[] => {
      return hits.map((hit: any) => ({
        _id: hit._id, // OpenSearch document ID for deduplication
        chunk_id: hit._source.chunk_id,
        doc_id: hit._source.doc_id,
        tenant_id: hit._source.tenant_id,
        original_file_name: hit._source.original_file_name,
        s3_url: hit._source.s3_url,
        s3_key: hit._source.s3_key,
        text: hit._source.text,
        page_start: hit._source.page_start,
        page_end: hit._source.page_end,
        page_number: hit._source.page_number,
        section_title: hit._source.section_title,
        clause_number: hit._source.clause_number,
        source_context: hit._source.source_context,
        start_index: hit._source.start_index,
        end_index: hit._source.end_index,
        model_version: hit._source.model_version,
        created_at: hit._source.created_at,
        score: hit._score || 1.0, // No scoring in deterministic mode, but keep field
        judiciary: hit._source.judiciary,
        parties: hit._source.parties,
        dates: hit._source.dates,
        jurisdictions: hit._source.jurisdictions,
        case_names: hit._source.case_names,
        topics: hit._source.topics,
        case_numbers: hit._source.case_numbers,
        language: hit._source.language,
        ...(options.includeMetadata && { metadata: hit._source })
      }));
    };

    // Process initial batch
    if (initialResponse.hits?.hits) {
      allResults.push(...mapHitsToResults(initialResponse.hits.hits));
    }

    // Continue scrolling until we have all results
    let hasMore = initialResponse.hits?.hits?.length === body.size;
    while (hasMore && allResults.length < maxResults && scrollId) {
      const scrollResponse = await request(`/_search/scroll`, {
        method: 'POST',
        body: JSON.stringify({
          scroll: '1m',
          scroll_id: scrollId
        })
      });

      if (scrollResponse.hits?.hits && scrollResponse.hits.hits.length > 0) {
        allResults.push(...mapHitsToResults(scrollResponse.hits.hits));
        hasMore = scrollResponse.hits.hits.length === body.size;
      } else {
        hasMore = false;
      }
    }

    // Clear scroll context
    if (scrollId) {
      try {
        await request(`/_search/scroll`, {
          method: 'DELETE',
          body: JSON.stringify({ scroll_id: [scrollId] })
        });
      } catch (error) {
        logger.warn('Failed to clear scroll context:', error);
      }
    }

    // Post-filter by document type (text matching on filename/content)
    let filteredResults = allResults;
    if (querySpec.filters?.doc_types && querySpec.filters.doc_types.length > 0) {
      filteredResults = filterByDocumentType(allResults, querySpec.filters.doc_types);
    }

    // Apply file extension filter if specified
    if (querySpec.filters?.file_extensions && querySpec.filters.file_extensions.length > 0) {
      const allowedExtensions = querySpec.filters.file_extensions.map(ext => ext.toLowerCase());
      filteredResults = filteredResults.filter((result: any) => {
        if (!result.original_file_name) return false;
        const fileName = result.original_file_name.toLowerCase();
        const fileExtension = fileName.split('.').pop()?.toLowerCase();
        return fileExtension && allowedExtensions.includes(fileExtension);
      });
    }

    // Apply document date filtering
    filteredResults = filterByDocumentDates(filteredResults, querySpec.date_range);

    logger.info('✅ Deterministic search complete:', {
      totalRetrieved: allResults.length,
      filteredResults: filteredResults.length,
      uniqueDocs: new Set(filteredResults.map(r => r.doc_id)).size,
      filters: mustFilters.length,
      initialHits: initialResponse.hits?.total?.value || initialResponse.hits?.total || 0,
      scrollBatches: Math.ceil(allResults.length / body.size)
    });
    console.log('✅ Deterministic search complete:', {
      totalRetrieved: allResults.length,
      filteredResults: filteredResults.length,
      uniqueDocs: new Set(filteredResults.map(r => r.doc_id)).size,
      filters: mustFilters.length,
      initialHits: initialResponse.hits?.total?.value || initialResponse.hits?.total || 0
    });

    return filteredResults;
  } catch (error: any) {
    logger.error('❌ Deterministic search failed:', error);
    // Fallback: use exhaustive search
    logger.info('⚠️ Falling back to exhaustive search');
    const embeddingResult = await embed(querySpec.query_text);
    const queryVector = Array.isArray(embeddingResult)
      ? embeddingResult[0].vector
      : embeddingResult.vector;
    return await searchChunksExhaustive(queryVector, querySpec.query_text, options);
  }
}

/**
 * Filter results by document type (post-search text matching)
 */
function filterByDocumentType(results: SearchResult[], docTypes: string[]): SearchResult[] {
  const allowedDocTypes = docTypes.map(t => t.toLowerCase());

  return results.filter((result: any) => {
    const fileName = (result.original_file_name || '').toLowerCase();
    const text = (result.text || '').toLowerCase();

    const keywords: Record<string, string[]> = {
      'invoice': ['invoice', 'inv-', 'inv_', 'inv '],
      'shipping_document': ['shipping', 'shipment', 'delivery', 'packing list', 'bill of lading'],
      'purchase_order': ['purchase order', 'po-', 'po_', 'p.o.', 'po '],
      'receipt': ['receipt', 'rec-', 'rec_'],
      'bill': ['bill', 'billing'],
      'statement': ['statement', 'stmt'],
      'report': ['report', 'rpt'],
      'memo': ['memo', 'memorandum'],
      'letter': ['letter'],
      'email': ['email', 'e-mail'],
      'contract': ['contract', 'agreement'],
      'agreement': ['agreement', 'contract'],
      'order': ['order', 'court order'],
      'judgment': ['judgment', 'judgement'],
      'case_law': ['case', 'law', 'legal'],
    };

    return allowedDocTypes.some(docType => {
      const typeKeywords = keywords[docType] || [docType];
      return typeKeywords.some(keyword => fileName.includes(keyword) || text.includes(keyword));
    });
  });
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
        filter: []
        // tenant_id filter removed - field doesn't exist in OpenSearch index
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
  options: SearchOptions & { s3Key?: string } = {}
): Promise<SearchResult[]> {
  logger.info(`🔍 getDocumentChunks called:`, {
    docId,
    s3Key: options.s3Key,
    size: options.size || 1000,
    tenantId: options.tenantId,
    index: CHUNKS_INDEX
  });

  // Try without tenant_id filter first (chunks might not have tenant_id set)
  // Try searching by doc_id first
  const filters: any[] = [];  // Start with empty filters - don't filter by tenant_id initially

  let body: any = {
    size: options.size || 1000,  // Increase default size to get all chunks
    query: {
      bool: {
        must: [
          { term: { doc_id: docId } }
        ],
        filter: filters
      }
    },
    sort: [
      { page_start: { order: 'asc' } },
      { created_at: { order: 'asc' } }
    ]
  };

  let response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  logger.info(`📊 getDocumentChunks response (by doc_id, without tenant filter):`, {
    totalHits: response.hits?.total?.value || response.hits?.total || 0,
    hitsLength: response.hits?.hits?.length || 0,
    docId
  });

  // If no results and s3Key is provided, try searching by s3_key
  if ((response.hits?.hits?.length || 0) === 0 && options.s3Key) {
    logger.info(`⚠️ No chunks found by doc_id, trying to search by s3_key: ${options.s3Key}`);
    body = {
      size: options.size || 1000,
      query: {
        bool: {
          must: [
            { term: { s3_key: options.s3Key } }
          ],
          filter: filters
        }
      },
      sort: [
        { page_start: { order: 'asc' } },
        { created_at: { order: 'asc' } }
      ]
    };

    response = await request(`/${CHUNKS_INDEX}/_search`, {
      method: 'POST',
      body: JSON.stringify(body)
    });

    logger.info(`📊 getDocumentChunks response (by s3_key):`, {
      totalHits: response.hits?.total?.value || response.hits?.total || 0,
      hitsLength: response.hits?.hits?.length || 0,
      s3Key: options.s3Key
    });
  }

  // tenant_id filter fallback removed - field doesn't exist in OpenSearch index

  const results = response.hits.hits.map((hit: any) => ({
    _id: hit._id, // OpenSearch document ID for deduplication
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    original_file_name: hit._source.original_file_name,
    s3_url: hit._source.s3_url,
    s3_key: hit._source.s3_key,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    page_number: hit._source.page_number,
    section_title: hit._source.section_title,
    clause_number: hit._source.clause_number,
    source_context: hit._source.source_context,
    start_index: hit._source.start_index,
    end_index: hit._source.end_index,
    model_version: hit._source.model_version,
    created_at: hit._source.created_at,
    score: hit._score || 1.0,
    // Entity fields
    judiciary: hit._source.judiciary,
    parties: hit._source.parties,
    dates: hit._source.dates,
    jurisdictions: hit._source.jurisdictions,
    case_names: hit._source.case_names,
    topics: hit._source.topics,
    case_numbers: hit._source.case_numbers,
    language: hit._source.language,
    ...(options.includeMetadata && { metadata: hit._source })
  }));

  logger.info(`✅ getDocumentChunks returning ${results.length} chunks for docId ${docId}`);

  return results;
}

// Delete chunks for a document
export async function deleteDocumentChunks(docId: string, tenantId?: string): Promise<void> {
  const body = {
    query: {
      bool: {
        must: [
          { term: { doc_id: docId } }
        ]
        // tenant_id filter removed - field doesn't exist in OpenSearch index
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

// Get all chunks for re-indexing (for adding S3 URLs to existing chunks)
export async function getAllChunksForReindexing(size = 1000): Promise<SearchResult[]> {
  const body = {
    size,
    query: {
      match_all: {}
    }
  };

  const response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return response.hits.hits.map((hit: any) => ({
    _id: hit._id, // OpenSearch document ID for deduplication
    chunk_id: hit._source.chunk_id,
    doc_id: hit._source.doc_id,
    tenant_id: hit._source.tenant_id,
    original_file_name: hit._source.original_file_name,
    s3_url: hit._source.s3_url,
    s3_key: hit._source.s3_key,
    text: hit._source.text,
    page_start: hit._source.page_start,
    page_end: hit._source.page_end,
    page_number: hit._source.page_number,
    section_title: hit._source.section_title,
    clause_number: hit._source.clause_number,
    source_context: hit._source.source_context,
    start_index: hit._source.start_index,
    end_index: hit._source.end_index,
    model_version: hit._source.model_version,
    created_at: hit._source.created_at,
    score: hit._score || 1.0
  }));
}

// Update chunk with S3 URL (for re-indexing without requiring embedding)
export async function updateChunkS3Url(chunkId: string, s3Url: string, s3Key: string, originalFileName?: string): Promise<void> {
  try {
    const updateDoc: any = {
      s3_url: s3Url,
      s3_key: s3Key
    };

    if (originalFileName) {
      updateDoc.original_file_name = originalFileName;
    }

    const updateBody = {
      doc: updateDoc
    };

    await request(`/${CHUNKS_INDEX}/_update/${encodeURIComponent(chunkId)}`, {
      method: 'POST',
      body: JSON.stringify(updateBody)
    });

    logger.info(`✅ Updated chunk ${chunkId} with S3 URL${originalFileName ? ` and filename ${originalFileName}` : ''}`);
  } catch (error) {
    logger.error(`❌ Failed to update chunk ${chunkId}:`, error);
    throw error;
  }
}

export async function updateDocumentS3KeyReferences(params: {
  docId?: string;
  oldKey?: string;
  newKey: string;
  originalFileName?: string | null;
}): Promise<void> {
  const should: any[] = [];

  if (params.docId) {
    should.push({ term: { doc_id: params.docId } });
  }

  if (params.oldKey) {
    should.push({ term: { s3_key: params.oldKey } });
    should.push({ term: { doc_id: params.oldKey } });
  }

  if (should.length === 0) {
    logger.info('ℹ️ updateDocumentS3KeyReferences skipped - no matching criteria provided');
    return;
  }

  const s3Url = generateS3Url(params.newKey);
  const fileName = params.originalFileName ?? (params.newKey.split('/').pop() || undefined);
  const newDocId = params.docId ?? params.newKey;

  const body = {
    script: {
      source: `
        ctx._source.s3_key = params.newKey;
        ctx._source.s3_url = params.newUrl;
        if (params.fileName != null) {
          ctx._source.original_file_name = params.fileName;
        }
        if (params.oldKey != null && ctx._source.doc_id == params.oldKey) {
          ctx._source.doc_id = params.newDocId;
        }
      `,
      params: {
        newKey: params.newKey,
        newUrl: s3Url,
        fileName,
        oldKey: params.oldKey,
        newDocId
      }
    },
    query: {
      bool: {
        should,
        minimum_should_match: 1
      }
    }
  };

  try {
    await request(`/${CHUNKS_INDEX}/_update_by_query`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    logger.info('✅ Updated document S3 key references in OpenSearch', {
      docId: params.docId,
      oldKey: params.oldKey,
      newKey: params.newKey
    });
  } catch (error) {
    logger.error('❌ Failed to update document S3 references:', {
      docId: params.docId,
      oldKey: params.oldKey,
      newKey: params.newKey,
      error
    });
    throw error;
  }
}