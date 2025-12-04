import { generateS3Url } from './s3Service';
import logger from '../utils/logger';

const BASE_URL = process.env.OPENSEARCH_URL as string;
const USER = process.env.OPENSEARCH_USERNAME as string | undefined;
const PASS = process.env.OPENSEARCH_PASSWORD as string | undefined;

const EMBED_DIM = Number(process.env.EMBEDDING_DIM || 1536);
export const CHUNKS_INDEX = process.env.OS_CHUNKS_INDEX || 'chunks';
export const DOCS_INDEX = process.env.OS_DOCS_INDEX || 'documents';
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
  // console.log('🔧 Building vector clause:', JSON.stringify(clauseInfo, null, 2));
  logger.info('🔧 Building vector clause:', clauseInfo);
  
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
    logger.info('📋 Neural query clause:', JSON.stringify(clause, null, 2));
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
  logger.info('📋 KNN query clause:', JSON.stringify(clause, null, 2));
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
  
  logger.info('🌐 OpenSearch Request Debug:', {
    url: fullUrl,
    method: init.method || 'GET',
    hasAuth: !!authHeadersObj.Authorization,
    authHeader: authHeadersObj.Authorization ? 'Basic ***' : 'None',
    baseUrl: BASE_URL,
    path: path,
    ...(requestBody && { requestBody: JSON.stringify(requestBody, null, 2) })
  });
  
  const res = await fetch(fullUrl, {
    ...init,
    headers: finalHeaders,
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
    
    const errorDetails = {
      status: res.status,
      statusText: res.statusText,
      url: fullUrl,
      errorBody: typeof errorBody === 'string' ? errorBody : JSON.stringify(errorBody, null, 2),
      requestBody: requestBody ? JSON.stringify(requestBody, null, 2) : null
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
        source_context: { type: 'text', analyzer: 'standard' },
        start_index: { type: 'integer' },
        end_index: { type: 'integer' },
        model_version: { type: 'keyword' },
        embedding: { type: 'knn_vector', dimension: EMBED_DIM },
        created_at: { type: 'date' },
        // Entity fields for enrichment
        judiciary: { type: 'keyword' },
        parties: { type: 'keyword' },
        dates: { type: 'keyword' },
        jurisdictions: { type: 'keyword' },
        case_names: { type: 'text' },
        topics: { type: 'keyword' },
        case_numbers: { type: 'keyword' },
        language: { type: 'keyword' },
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
  // Entity fields for enrichment
  judiciary?: string[];
  parties?: string[];
  dates?: string[];
  jurisdictions?: string[];
  case_names?: string[];
  topics?: string[];
  case_numbers?: string[];
  language?: string[];
}) {
  logger.info('📝 Indexing chunk to OpenSearch:', {
    chunk_id: doc.chunk_id,
    doc_id: doc.doc_id,
    text_length: doc.text.length,
    vector_length: doc.embedding?.length || 0,
    model_version: doc.model_version,
    page_start: doc.page_start,
    page_end: doc.page_end,
    created_at: doc.created_at
  });

  try {
    // Validate dates before indexing to prevent OpenSearch errors
    const { filterValidDates } = await import('../utils/dateValidator');
    const docToIndex = { ...doc };
    if (docToIndex.dates && Array.isArray(docToIndex.dates)) {
      docToIndex.dates = filterValidDates(docToIndex.dates);
      if (docToIndex.dates.length === 0) {
        delete docToIndex.dates; // Remove empty array
      }
    }
    
    const response = await request(`/${CHUNKS_INDEX}/_doc/${encodeURIComponent(doc.chunk_id)}`, {
      method: 'PUT',
      body: JSON.stringify(docToIndex),
    });
    
    logger.info('✅ Chunk indexed successfully:', {
      chunk_id: doc.chunk_id,
      doc_id: doc.doc_id,
      response: response,
      hasEmbedding: !!doc.embedding,
      embeddingLength: doc.embedding?.length || 0
    });
    
    // Refresh the index to ensure the embedding field is built for ANN search
    // This is important for knn_vector fields to be searchable
    if (doc.embedding && doc.embedding.length > 0) {
      try {
        await request(`/${CHUNKS_INDEX}/_refresh`, { method: 'POST' });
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
      error: error
    });
    throw error;
  }
}

// Types for search functionality
export interface SearchOptions {
  size?: number;
  tenantId?: string;
  docId?: string;
  minScore?: number;
  includeMetadata?: boolean;
  querySpec?: import('../types/queryTransformation').QuerySpec;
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
  if (querySpec.parties && querySpec.parties.length > 0) {
    const partyClauses = querySpec.parties.flatMap(party => [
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
      }
    ]);

    filters.push({
      bool: {
        should: partyClauses,
        minimum_should_match: 1
      }
    });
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
    if (options.tenantId) {
      filters.push({ term: { tenant_id: options.tenantId } });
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
      query: {
        bool: {
          must: [ vectorClause ],
          filter: filters
        }
      },
      ...(options.minScore ? { min_score: options.minScore } : {})
    };

    // console.log('🔍 Vector search request body:', JSON.stringify(body, null, 2));
    const searchDetails = {
      index: CHUNKS_INDEX,
      vectorField: VECTOR_FIELD,
      vectorLength: queryVector.length,
      size: options.size || 10,
      filters: filters.length,
      hasMinScore: !!options.minScore
    };
    // console.log('🔍 Vector search details:', JSON.stringify(searchDetails, null, 2));
    logger.info('🔍 Vector search request body:', JSON.stringify(body, null, 2));
    logger.info('🔍 Vector search details:', searchDetails);

    const response = await request(`/${CHUNKS_INDEX}/_search`, {
      method: 'POST',
      body: JSON.stringify(body)
    });

    logger.info('✅ Vector search successful:', {
      totalHits: response.hits?.total?.value || response.hits?.total || 0,
      hitsReturned: response.hits?.hits?.length || 0
    });

  let results = response.hits.hits.map((hit: any) => ({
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
  if (options.tenantId) {
    filters.push({ term: { "tenant_id.keyword": options.tenantId } });
  }
  if (docIdsToSearch.length > 0) {
    if (docIdsToSearch.length > 1) {
      filters.push({ terms: { "doc_id.keyword": docIdsToSearch } });
    } else {
      filters.push({ term: { "doc_id.keyword": docIdsToSearch[0] } });
    }
  }

  // Add QuerySpec filters (date range, parties, etc.)
  const querySpecFilters = buildQuerySpecFilters(options.querySpec);
  filters.push(...querySpecFilters);

  // Use "should" instead of "must" so we can return all chunks even if query doesn't match
  // This ensures we get all attached documents' chunks regardless of search match
  const body = {
    size: options.size || 1000,  // Increase size to get all chunks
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

  const response = await request(`/${CHUNKS_INDEX}/_search`, {
    method: 'POST',
    body: JSON.stringify(body)
  });

  // Filter by file extension if specified in QuerySpec
  let results = response.hits.hits.map((hit: any) => ({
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

  // Apply document date filtering post-search (using dates field)
  results = filterByDocumentDates(results, options.querySpec?.date_range);

  return results;
}

/**
 * Build adaptive query based on retrieval characteristics
 * Uses strict term matching for exact codes, semantic matching for other terms
 */
function buildAdaptiveQuery(
  queryVector: number[],
  queryText: string,
  characteristics?: import('../types/queryTransformation').RetrievalCharacteristics,
  options: SearchOptions = {}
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
    if (options.tenantId) {
      filters.push({ term: { tenant_id: options.tenantId } });
    }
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

    // Use adaptive query building if characteristics are present
    const characteristics = options.querySpec?.retrievalCharacteristics;
    let queryClause: any;
    
    if (characteristics) {
      queryClause = buildAdaptiveQuery(queryVector, queryText, characteristics, options);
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
      
      // Add exact match boosting if exact matches are detected
      try {
        const { extractExactMatches, buildExactMatchBoosts } = await import('../utils/exactMatchDetection');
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
    
    const body = {
      size: options.size || 10,
      query: {
        bool: {
          ...queryClause.bool,
          filter: filters
        }
      },
      ...(options.minScore ? { min_score: options.minScore } : {})
    };

    // console.log('🔍 Hybrid search request body:', JSON.stringify(body, null, 2));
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
    // console.log('🔍 Hybrid search details:', JSON.stringify(hybridSearchDetails, null, 2));
    logger.info('🔍 Hybrid search request body:', JSON.stringify(body, null, 2));
    logger.info('🔍 Hybrid search details:', hybridSearchDetails);

    const response = await request(`/${CHUNKS_INDEX}/_search`, {
      method: 'POST',
      body: JSON.stringify(body)
    });

    logger.info('✅ Hybrid search successful:', {
      totalHits: response.hits?.total?.value || response.hits?.total || 0,
      hitsReturned: response.hits?.hits?.length || 0
    });

  // Filter by file extension if specified in QuerySpec
  let results = response.hits.hits.map((hit: any) => ({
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
  const maxExhaustiveResults = parseInt(process.env.MAX_EXHAUSTIVE_RESULTS || '1000', 10);
  
  try {
    // Apply docId filter from QuerySpec if available
    const effectiveDocId = options.querySpec?.doc_refs && options.querySpec.doc_refs.length > 0
      ? options.querySpec.doc_refs[0]
      : options.docId;

    // Build filters array
    const filters: any[] = [];
    if (options.tenantId) {
      filters.push({ term: { tenant_id: options.tenantId } });
    }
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
      const { extractExactMatches, buildExactMatchBoosts } = await import('../utils/exactMatchDetection');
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
      hasFilters: filters.length > 0
    });

    const initialResponse = await request(`/${CHUNKS_INDEX}/_search?scroll=1m`, {
      method: 'POST',
      body: JSON.stringify(body)
    });

    const scrollId = initialResponse._scroll_id;
    const allResults: SearchResult[] = [];

    // Process initial batch
    if (initialResponse.hits?.hits) {
      const batch = initialResponse.hits.hits.map((hit: any) => ({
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

    logger.info('✅ Exhaustive search complete:', {
      totalRetrieved: allResults.length,
      finalResults: results.length,
      maxLimit: maxExhaustiveResults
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
    logger.info('🎯 Starting DETERMINISTIC search:', {
      query: querySpec.query_text?.substring(0, 100),
      hasParties: (querySpec.parties?.length || 0) > 0,
      hasExactIdentifiers: (querySpec.exactIdentifiers?.length || 0) > 0,
      exactIdentifiers: querySpec.exactIdentifiers || [],
      docTypes: querySpec.filters?.doc_types || [],
      useShouldClause: querySpec.retrievalCharacteristics?.useShouldClause,
      minimumShouldMatch: querySpec.retrievalCharacteristics?.minimumShouldMatch
    });

    // Build MUST filters (deterministic, no scoring)
    const mustFilters: any[] = [];
    
    // 1. Tenant filter
    if (options.tenantId) {
      mustFilters.push({ term: { tenant_id: options.tenantId } });
    }
    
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
    const partyClauses: any[] = [];
    if (querySpec.parties && querySpec.parties.length > 0) {
      querySpec.parties.forEach(party => {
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
    
    // Build identifier clauses
    const identifierClauses: any[] = [];
    if (querySpec.exactIdentifiers && querySpec.exactIdentifiers.length > 0) {
      querySpec.exactIdentifiers.forEach(identifier => {
        identifierClauses.push({
          match_phrase: { 
            text: {
              query: identifier,
              slop: 0  // No word reordering allowed
            }
          }
        });
      });
      logger.info('🎯 Adding exact identifier filters:', { 
        identifiers: querySpec.exactIdentifiers,
        identifierCount: querySpec.exactIdentifiers.length 
      });
      console.log('🎯 Adding exact identifier filters:', querySpec.exactIdentifiers);
    }
    
    // 4. Date range filter will be handled in final query building (to separate required vs flexible filters)
    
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
      const { embed } = await import('./aiService');
      const embeddingResult = await embed(querySpec.query_text);
      const queryVector = Array.isArray(embeddingResult) 
        ? embeddingResult[0].vector 
        : embeddingResult.vector;
      return await searchChunksExhaustive(queryVector, querySpec.query_text, options);
    }
    
    // Build query structure: Use should at top level if useShouldClause is true
    // Separate required filters (tenant, doc_id) from flexible filters (parties, identifiers)
    const requiredFilters: any[] = [];
    if (options.tenantId) {
      requiredFilters.push({ term: { tenant_id: options.tenantId } });
    }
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
    
    // Build final query structure
    let finalQuery: any;
    
    if (useShouldClause && (partyClauses.length > 0 || identifierClauses.length > 0)) {
      // Pure should clause at top level (matching user's example)
      const combinedShould: any[] = [];
      if (partyClauses.length > 0) {
        combinedShould.push(...partyClauses);
      }
      if (identifierClauses.length > 0) {
        combinedShould.push(...identifierClauses);
      }
      
      // Create nested bool.should structure matching the example
      const shouldClause = {
        bool: {
          should: [
            {
              bool: {
                should: combinedShould,
                minimum_should_match: minimumShouldMatch
              }
            }
          ]
        }
      };
      
      // Combine required filters with should clause
      if (requiredFilters.length > 0) {
        finalQuery = {
          bool: {
            must: requiredFilters,
            should: shouldClause.bool.should,
            minimum_should_match: 1
          }
        };
      } else {
        finalQuery = shouldClause;
      }
    } else {
      // Use must clauses (strict matching) - combine all filters
      const allMustFilters = [...requiredFilters, ...mustFilters];
      finalQuery = {
        bool: {
          must: allMustFilters
        }
      };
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
    logger.info('📋 QuerySpec for deterministic search:', {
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

    logger.info('🔍 Deterministic search OpenSearch query (no embeddings):', JSON.stringify(loggableBody, null, 2));
    console.log('🔍 Deterministic search OpenSearch query (no embeddings):', JSON.stringify(loggableBody, null, 2));
    
    // Also log the full query body for debugging (it's already clean - no embeddings)
    logger.info('🔍 Full OpenSearch query body:', JSON.stringify(body, null, 2));
    console.log('🔍 Full OpenSearch query body:', JSON.stringify(body, null, 2));
    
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
    
    // Use scroll to get ALL matching documents
    const initialResponse = await request(`/${CHUNKS_INDEX}/_search?scroll=1m`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    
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
    const { embed } = await import('./aiService');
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
          { term: { "doc_id.keyword": docId } }
        ],
        filter: filters
      }
    },
    sort: [
      { page_start: { order: 'asc' } },
      { created_at: { order: 'asc' } }
    ]
  };

  logger.info(`🔍 getDocumentChunks query body (by doc_id, without tenant filter):`, JSON.stringify(body, null, 2));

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
            { term: { "s3_key.keyword": options.s3Key } }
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

  // If still no results and tenantId is provided, try with tenant_id filter as fallback
  if ((response.hits?.hits?.length || 0) === 0 && options.tenantId) {
    logger.info(`⚠️ No chunks found without tenant filter, trying with tenant_id filter...`);
    // Try doc_id with tenant filter first
    body = {
      size: options.size || 1000,
      query: {
        bool: {
          must: [
            { term: { "doc_id.keyword": docId } }
          ],
          filter: [
            { term: { "tenant_id.keyword": options.tenantId } }
          ]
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
    
    logger.info(`📊 getDocumentChunks response (by doc_id, with tenant filter):`, {
      totalHits: response.hits?.total?.value || response.hits?.total || 0,
      hitsLength: response.hits?.hits?.length || 0,
      docId
    });
    
    // If still nothing and s3Key is available, try s3_key with tenant filter
    if ((response.hits?.hits?.length || 0) === 0 && options.s3Key) {
      logger.info(`⚠️ No chunks found by doc_id with tenant filter, trying s3_key with tenant filter...`);
      body = {
        size: options.size || 1000,
        query: {
          bool: {
            must: [
              { term: { "s3_key.keyword": options.s3Key } }
            ],
            filter: [
              { term: { "tenant_id.keyword": options.tenantId } }
            ]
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
      
      logger.info(`📊 getDocumentChunks response (by s3_key, with tenant filter):`, {
        totalHits: response.hits?.total?.value || response.hits?.total || 0,
        hitsLength: response.hits?.hits?.length || 0,
        s3Key: options.s3Key
      });
    }
  }

  const results = response.hits.hits.map((hit: any) => ({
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