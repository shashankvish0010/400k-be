/**
 * Multi-Loop RAG Search Service
 * 
 * Implements 3-loop extraction strategy inspired by Gemini's file search:
 * - Loop 1: Exact matches (high precision, score >= 0.85)
 * - Loop 2: Related matches (case/document similarity, 0.70 <= score < 0.85)
 * - Loop 3: Similar documents (broader semantic, 0.60 <= score < 0.70)
 */

import { MultiLoopResults, LoopSearchOptions } from '../types/ragTypes';
import { SearchResult, SearchOptions } from './searchService';
import logger from '../utils/logger';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Perform multi-loop RAG search
 */
export async function performMultiLoopSearch(
  query: string,
  options: LoopSearchOptions = {}
): Promise<MultiLoopResults> {
  const startTime = Date.now();
  
  logger.info('🔄 Starting multi-loop RAG search:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    hasQuerySpec: !!options.querySpec
  });

  // Default thresholds
  const exactThreshold = options.exactMatchThreshold ?? 0.85;
  const relatedThreshold = options.relatedMatchThreshold ?? 0.70;
  const similarThreshold = options.similarMatchThreshold ?? 0.60;

  // Generate embedding for the query
  const service = await getAIService();
  const embedding = await service.embed(query);
  const queryVector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;

  // Base search options - use larger size to get more results for expansion
  const baseSearchOptions: SearchOptions = {
    tenantId: options.tenantId,
    docId: options.docId,
    querySpec: options.querySpec,
    size: Math.max(options.maxResults || 50, 100), // Get more results for multi-loop expansion
    minScore: similarThreshold // Start with lowest threshold to cast wide net
  };

  // Determine search type from options
  const searchType = options.searchType || 'hybrid';

  // Perform initial search (hybrid for best coverage)
  let allResults: SearchResult[] = [];
  
  try {
    // Import search functions dynamically to avoid circular dependencies
    const { searchChunksByVector, searchChunksByText, searchChunksHybrid } = await import('./searchService');
    
    if (searchType === 'vector') {
      allResults = await searchChunksByVector(queryVector, baseSearchOptions);
    } else if (searchType === 'text') {
      allResults = await searchChunksByText(query, baseSearchOptions);
    } else {
      // Hybrid search
      allResults = await searchChunksHybrid(queryVector, query, baseSearchOptions);
    }
  } catch (error) {
    logger.error('Error in initial search:', error);
    // Return empty results
    return {
      exactMatches: [],
      relatedMatches: [],
      similarDocuments: [],
      totalCount: 0,
      metadata: {
        loop1Count: 0,
        loop2Count: 0,
        loop3Count: 0,
        searchTime: Date.now() - startTime
      }
    };
  }

  logger.info(`📊 Initial search returned ${allResults.length} results`);

  // Categorize results into three loops - keep best chunk per document
  const exactMatches: SearchResult[] = [];
  const relatedMatches: SearchResult[] = [];
  const similarDocuments: SearchResult[] = [];

  // Track processed doc IDs and best chunks to avoid duplicates
  const exactDocMap = new Map<string, SearchResult>();
  const relatedDocMap = new Map<string, SearchResult>();
  const similarDocMap = new Map<string, SearchResult>();

  for (const result of allResults) {
    const score = result.score ?? 0;
    const docId = result.doc_id;
    if (!docId) continue;

    // Keep best chunk per document for each category
    if (score >= exactThreshold) {
      const existing = exactDocMap.get(docId);
      if (!existing || score > (existing.score ?? 0)) {
        exactDocMap.set(docId, result);
      }
    } else if (score >= relatedThreshold) {
      // Only add if not already in exact matches
      if (!exactDocMap.has(docId)) {
        const existing = relatedDocMap.get(docId);
        if (!existing || score > (existing.score ?? 0)) {
          relatedDocMap.set(docId, result);
        }
      }
    } else if (score >= similarThreshold) {
      // Only add if not already in exact or related matches
      if (!exactDocMap.has(docId) && !relatedDocMap.has(docId)) {
        const existing = similarDocMap.get(docId);
        if (!existing || score > (existing.score ?? 0)) {
          similarDocMap.set(docId, result);
        }
      }
    }
  }

  // Convert maps to arrays
  exactMatches.push(...Array.from(exactDocMap.values()));
  relatedMatches.push(...Array.from(relatedDocMap.values()));
  similarDocuments.push(...Array.from(similarDocMap.values()));

  // Loop 1: Perform exact match search with strict filters
  // Always run to ensure we find all exact matches (not just when < 5 results)
  if (options.querySpec) {
    logger.debug('🔍 Performing Loop 1: Exact match search with strict filters...');
    const loop1Results = await performLoop1ExactSearch(query, queryVector, {
      ...baseSearchOptions,
      size: Math.max(20, baseSearchOptions.size || 20), // Get more results for exact matches
      minScore: exactThreshold
    });
    
    // Merge with existing exact matches (avoid duplicates by doc_id)
    const existingDocIds = new Set(exactMatches.map(r => r.doc_id));
    for (const result of loop1Results) {
      const docId = result.doc_id;
      if (!docId || existingDocIds.has(docId)) continue;
      
      // Keep best chunk per document
      const existingMatch = exactMatches.find(r => r.doc_id === docId);
      if (!existingMatch || (result.score ?? 0) > (existingMatch.score ?? 0)) {
        if (existingMatch) {
          const index = exactMatches.indexOf(existingMatch);
          exactMatches[index] = result;
        } else {
          exactMatches.push(result);
        }
        existingDocIds.add(docId);
      }
    }
    
    logger.info(`✅ Loop 1 found ${exactMatches.length} exact match documents`);
  }

  // Loop 2: Perform related match search (expand search - find documents related to exact matches)
  // This expands the search by finding documents with similar characteristics from Loop 1 results
  logger.debug('🔍 Performing Loop 2: Related match search (expanding based on Loop 1 results)...');
  
  // Extract metadata from Loop 1 results to find related documents
  const loop1Metadata = extractMetadataFromResults(exactMatches);
  
  const loop2Results = await performLoop2RelatedSearch(
    query, 
    queryVector, 
    {
      ...baseSearchOptions,
      size: Math.max(50, baseSearchOptions.size || 50), // Get more results for expansion
      minScore: relatedThreshold
    },
    loop1Metadata // Pass Loop 1 metadata to find related documents
  );
  
  // Merge with existing related matches (avoid duplicates)
  const existingDocIds = new Set([
    ...exactMatches.map(r => r.doc_id),
    ...relatedMatches.map(r => r.doc_id)
  ]);
  
  for (const result of loop2Results) {
    const docId = result.doc_id;
    if (!docId || existingDocIds.has(docId)) continue;
    
    const score = result.score ?? 0;
    // Only add if score is in related range and not already in exact matches
    if (score >= relatedThreshold && score < exactThreshold) {
      // Keep best chunk per document
      const existingMatch = relatedMatches.find(r => r.doc_id === docId);
      if (!existingMatch || score > (existingMatch.score ?? 0)) {
        if (existingMatch) {
          const index = relatedMatches.indexOf(existingMatch);
          relatedMatches[index] = result;
        } else {
          relatedMatches.push(result);
        }
        existingDocIds.add(docId);
      }
    }
  }
  
  logger.info(`✅ Loop 2 found ${relatedMatches.length} related match documents (expanded from ${exactMatches.length} exact matches)`);

  const totalCount = exactMatches.length + relatedMatches.length + similarDocuments.length;
  const searchTime = Date.now() - startTime;

  logger.info('✅ Multi-loop search complete:', {
    exactMatches: exactMatches.length,
    relatedMatches: relatedMatches.length,
    similarDocuments: similarDocuments.length,
    totalCount,
    searchTime
  });

  return {
    exactMatches,
    relatedMatches,
    similarDocuments,
    totalCount,
    metadata: {
      loop1Count: exactMatches.length,
      loop2Count: relatedMatches.length,
      loop3Count: similarDocuments.length,
      searchTime
    }
  };
}

/**
 * Loop 1: Exact match search with high precision
 * Uses strict filters from QuerySpec (parties, jurisdictions, case names)
 */
async function performLoop1ExactSearch(
  query: string,
  queryVector: number[],
  options: SearchOptions
): Promise<SearchResult[]> {
  logger.debug('🔍 Loop 1: Performing exact match search...');
  
  // Import search functions dynamically
  const { searchChunksHybrid } = await import('./searchService');

  // Build strict filters from QuerySpec
  const filters: any[] = [];
  
  if (options.tenantId) {
    filters.push({ term: { tenant_id: options.tenantId } });
  }

  if (options.querySpec) {
    // Filter by parties if specified
    if (options.querySpec.parties && options.querySpec.parties.length > 0) {
      filters.push({
        terms: { parties: options.querySpec.parties }
      });
    }

    // Filter by jurisdictions if specified
    if (options.querySpec.jurisdictions && options.querySpec.jurisdictions.length > 0) {
      filters.push({
        terms: { jurisdictions: options.querySpec.jurisdictions }
      });
    }

    // Filter by case names if specified
    if (options.querySpec.case_names && options.querySpec.case_names.length > 0) {
      filters.push({
        terms: { case_names: options.querySpec.case_names }
      });
    }

    // Filter by doc_refs if specified
    if (options.querySpec.doc_refs && options.querySpec.doc_refs.length > 0) {
      if (options.querySpec.doc_refs.length === 1) {
        filters.push({ term: { doc_id: options.querySpec.doc_refs[0] } });
      } else {
        filters.push({ terms: { doc_id: options.querySpec.doc_refs } });
      }
    }
  }

  if (options.docId) {
    filters.push({ term: { doc_id: options.docId } });
  }

  // Use hybrid search with strict filters for exact matches
  const results = await searchChunksHybrid(queryVector, query, {
    ...options,
    size: options.size || 20,
    minScore: options.minScore || 0.85
  });

  // Additional filtering by score
  return results.filter(r => (r.score ?? 0) >= (options.minScore || 0.85));
}

/**
 * Extract metadata from search results to use for finding related documents
 */
function extractMetadataFromResults(results: SearchResult[]): {
  parties?: string[];
  jurisdictions?: string[];
  topics?: string[];
  docTypes?: string[];
  dateRange?: { min?: number; max?: number };
} {
  const metadata: {
    parties?: Set<string>;
    jurisdictions?: Set<string>;
    topics?: Set<string>;
    docTypes?: Set<string>;
    dates?: number[];
  } = {};

  for (const result of results) {
    // Extract from result metadata if available
    if ((result as any).parties && Array.isArray((result as any).parties)) {
      if (!metadata.parties) metadata.parties = new Set();
      (result as any).parties.forEach((p: string) => metadata.parties!.add(p));
    }
    if ((result as any).jurisdictions && Array.isArray((result as any).jurisdictions)) {
      if (!metadata.jurisdictions) metadata.jurisdictions = new Set();
      (result as any).jurisdictions.forEach((j: string) => metadata.jurisdictions!.add(j));
    }
    if ((result as any).topics && Array.isArray((result as any).topics)) {
      if (!metadata.topics) metadata.topics = new Set();
      (result as any).topics.forEach((t: string) => metadata.topics!.add(t));
    }
  }

  return {
    parties: metadata.parties ? Array.from(metadata.parties) : undefined,
    jurisdictions: metadata.jurisdictions ? Array.from(metadata.jurisdictions) : undefined,
    topics: metadata.topics ? Array.from(metadata.topics) : undefined,
    docTypes: metadata.docTypes ? Array.from(metadata.docTypes) : undefined,
    dateRange: metadata.dates && metadata.dates.length > 0 
      ? { min: Math.min(...metadata.dates), max: Math.max(...metadata.dates) }
      : undefined
  };
}

/**
 * Loop 2: Related match search
 * Case-based similarity and document aboutness
 * Uses metadata from Loop 1 results to find related documents
 */
async function performLoop2RelatedSearch(
  query: string,
  queryVector: number[],
  options: SearchOptions,
  loop1Metadata?: {
    parties?: string[];
    jurisdictions?: string[];
    topics?: string[];
    docTypes?: string[];
    dateRange?: { min?: number; max?: number };
  }
): Promise<SearchResult[]> {
  logger.debug('🔍 Loop 2: Performing related match search...');
  
  // Import search functions dynamically
  const { searchChunksHybrid } = await import('./searchService');

  // Build related filters (less strict than Loop 1, but use Loop 1 metadata if available)
  const filters: any[] = [];
  
  if (options.tenantId) {
    filters.push({ term: { tenant_id: options.tenantId } });
  }

  // Use Loop 1 metadata to find related documents
  if (loop1Metadata) {
    if (loop1Metadata.parties && loop1Metadata.parties.length > 0) {
      // Limit parties to prevent clause overflow (terms query has limits too)
      const maxParties = Math.min(loop1Metadata.parties.length, 1000);
      const parties = loop1Metadata.parties.slice(0, maxParties);
      
      if (loop1Metadata.parties.length > maxParties) {
        logger.warn(`⚠️ Too many parties from Loop 1 (${loop1Metadata.parties.length}), limiting to ${maxParties} to prevent clause overflow`);
      }
      
      // Find documents with same parties (related documents)
      filters.push({
        terms: { parties: parties }
      });
    }
    if (loop1Metadata.jurisdictions && loop1Metadata.jurisdictions.length > 0) {
      filters.push({
        terms: { jurisdictions: loop1Metadata.jurisdictions }
      });
    }
    if (loop1Metadata.topics && loop1Metadata.topics.length > 0) {
      // Limit topics to prevent clause overflow
      const maxTopics = Math.min(loop1Metadata.topics.length, 500);
      const topics = loop1Metadata.topics.slice(0, maxTopics);
      
      if (loop1Metadata.topics.length > maxTopics) {
        logger.warn(`⚠️ Too many topics (${loop1Metadata.topics.length}), limiting to ${maxTopics} to prevent clause overflow`);
      }
      
      // Use should clause for topics (less strict - find documents with any of these topics)
      filters.push({
        bool: {
          should: topics.map(topic => ({
            match: { topics: topic }
          })),
          minimum_should_match: 1
        }
      });
    }
  }

  if (options.querySpec) {
    // For related matches, we can relax some filters
    // Still filter by topics if specified
    if (options.querySpec.topics && options.querySpec.topics.length > 0 && !loop1Metadata?.topics) {
      // Limit topics to prevent clause overflow
      const maxTopics = Math.min(options.querySpec.topics.length, 500);
      const topics = options.querySpec.topics.slice(0, maxTopics);
      
      if (options.querySpec.topics.length > maxTopics) {
        logger.warn(`⚠️ Too many topics (${options.querySpec.topics.length}), limiting to ${maxTopics} to prevent clause overflow`);
      }
      
      // Use should clause for topics (less strict)
      filters.push({
        bool: {
          should: topics.map(topic => ({
            match: { topics: topic }
          })),
          minimum_should_match: 1
        }
      });
    }

    // Don't filter by doc_refs in Loop 2 - we want to find NEW related documents
    // (removed doc_refs filter to allow expansion)
  }

  // Don't use docId filter in Loop 2 - we want to expand beyond specific documents
  // (removed docId filter)

  // Use hybrid search with relaxed filters and broader scope
  const results = await searchChunksHybrid(queryVector, query, {
    ...options,
    size: options.size || 50, // Larger size for expansion
    minScore: options.minScore || 0.70,
    docId: undefined, // Remove docId filter for expansion
    querySpec: loop1Metadata && options.querySpec ? {
      ...options.querySpec,
      intent: options.querySpec.intent, // Ensure intent is preserved
      parties: loop1Metadata.parties,
      jurisdictions: loop1Metadata.jurisdictions,
      topics: loop1Metadata.topics
    } : options.querySpec
  });

  // Filter by score range for related matches
  const minScore = options.minScore || 0.70;
  const maxScore = 0.85; // Below exact threshold
  return results.filter(r => {
    const score = r.score ?? 0;
    return score >= minScore && score < maxScore;
  });
}

