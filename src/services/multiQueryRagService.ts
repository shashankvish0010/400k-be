/**
 * Multi-Query RAG Service
 * 
 * Generates multiple query variations and fuses results using RRF
 */

import { MultiQueryOptions, RetrievalResult } from '../types/retrievalStrategies';
import { SearchResult, searchChunksHybrid } from './searchService';
import { TaskPlan } from '../types/taskPlanning';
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
 * Perform multi-query retrieval
 */
export async function multiQueryRetrieve(
  query: string,
  options: MultiQueryOptions
): Promise<RetrievalResult> {
  const startTime = Date.now();
  
  logger.info('🔄 Starting multi-query retrieval:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    numVariations: options.numVariations || 3
  });

  try {
    // Generate query variations
    const queryVariations = await generateQueryVariations(
      query,
      options.taskPlan,
      options.numVariations || 3
    );

    logger.info('✅ Generated query variations:', {
      count: queryVariations.length,
      variations: queryVariations
    });
    
    // Log all queries being used for OpenSearch
    console.log(`🔍 OpenSearch Queries: ${queryVariations.map(q => `"${q}"`).join(' | ')}`);

    // Search with each variation in parallel
    const searchPromises = queryVariations.map(async (variation) => {
      const embedding = await getEmbedding(variation);
      return searchChunksHybrid(embedding, variation, {
        size: options.maxResults || 50,
        tenantId: options.tenantId,
        docId: options.docId,
        minScore: options.minScore
      });
    });

    const resultSets = await Promise.all(searchPromises);

    // Fuse results using RRF
    const fusedResults = fuseWithRRF(resultSets);

    // Limit results
    const limitedResults = fusedResults.slice(0, options.maxResults || 50);

    // Build document summary
    const documents = buildDocumentSummary(limitedResults);

    const searchTime = Date.now() - startTime;

    logger.info('✅ Multi-query retrieval complete:', {
      variations: queryVariations.length,
      totalResults: fusedResults.length,
      finalResults: limitedResults.length,
      searchTime
    });

    return {
      chunks: limitedResults,
      documents,
      totalCount: limitedResults.length,
      searchTime,
      strategy: 'multi-query',
      metadata: {
        queryVariations
      }
    };
  } catch (error) {
    logger.error('❌ Multi-query retrieval failed:', error);
    throw error;
  }
}

/**
 * Generate query variations using LLM
 */
async function generateQueryVariations(
  query: string,
  taskPlan?: TaskPlan,
  numVariations: number = 3
): Promise<string[]> {
  try {
    const service = await getAIService();
    
    const prompt = `Generate ${numVariations} different query variations for the following search query. Each variation should:
1. Use different wording but maintain the same intent
2. Include relevant synonyms or related terms
3. Be optimized for document search

Original query: "${query}"
${taskPlan ? `Task type: ${taskPlan.taskType}` : ''}

Return a JSON array of query strings:
["variation 1", "variation 2", "variation 3", ...]

Only return the JSON array, no other text.`;

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 500,
      temperature: 0.7
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const variations = JSON.parse(jsonMatch[0]);
      if (Array.isArray(variations) && variations.length > 0) {
        // Include original query as first variation
        return [query, ...variations.slice(0, numVariations - 1)];
      }
    }
  } catch (error) {
    logger.warn('Failed to generate query variations with LLM:', error);
  }

  // Fallback: generate simple variations
  return generateQueryVariationsHeuristic(query, numVariations);
}

/**
 * Generate query variations heuristically
 */
function generateQueryVariationsHeuristic(
  query: string,
  numVariations: number
): string[] {
  const variations: string[] = [query];
  
  // Add variations with common synonyms
  const lowerQuery = query.toLowerCase();
  
  // Variation 1: Add "all" or "every"
  if (!lowerQuery.includes('all') && !lowerQuery.includes('every')) {
    variations.push(`all ${query}`);
  }
  
  // Variation 2: Add "related to" or "about"
  if (!lowerQuery.includes('related') && !lowerQuery.includes('about')) {
    variations.push(`related to ${query}`);
  }
  
  // Variation 3: Expand with "information" or "details"
  if (!lowerQuery.includes('information') && !lowerQuery.includes('details')) {
    variations.push(`${query} information`);
  }
  
  // Return unique variations up to numVariations
  return Array.from(new Set(variations)).slice(0, numVariations);
}

/**
 * Get embedding for query
 */
async function getEmbedding(query: string): Promise<number[]> {
  const service = await getAIService();
  const embedding = await service.embed(query);
  return Array.isArray(embedding) ? embedding[0].vector : embedding.vector;
}

/**
 * Fuse multiple result sets using Reciprocal Rank Fusion (RRF)
 */
export function fuseWithRRF(resultSets: SearchResult[][]): SearchResult[] {
  const resultMap = new Map<string, SearchResult & { rrfScore: number }>();
  
  // Process each result set
  resultSets.forEach((results, setIndex) => {
    results.forEach((result, rank) => {
      const key = result.chunk_id || result.doc_id || `${setIndex}_${rank}`;
      const rrfScore = calculateRRFScore(rank + 1);
      
      if (resultMap.has(key)) {
        // Add to existing RRF score
        resultMap.get(key)!.rrfScore += rrfScore;
      } else {
        // Create new entry
        resultMap.set(key, { ...result, rrfScore });
      }
    });
  });
  
  // Sort by RRF score (descending) and remove RRF score from result
  const fused = Array.from(resultMap.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(({ rrfScore, ...result }) => result);
  
  return fused;
}

/**
 * Calculate RRF (Reciprocal Rank Fusion) score
 */
export function calculateRRFScore(rank: number, k: number = 60): number {
  return 1 / (k + rank);
}

/**
 * Build document summary from results
 */
function buildDocumentSummary(results: SearchResult[]): Array<{
  doc_id: string;
  doc_name: string;
  chunk_count: number;
  best_score: number;
}> {
  const docMap = new Map<string, {
    doc_id: string;
    doc_name: string;
    chunk_count: number;
    best_score: number;
  }>();
  
  for (const result of results) {
    const docId = result.doc_id || 'unknown';
    const docName = result.original_file_name || docId;
    const score = result.score || 0;
    
    if (docMap.has(docId)) {
      const existing = docMap.get(docId)!;
      existing.chunk_count += 1;
      existing.best_score = Math.max(existing.best_score, score);
    } else {
      docMap.set(docId, {
        doc_id: docId,
        doc_name: docName,
        chunk_count: 1,
        best_score: score
      });
    }
  }
  
  return Array.from(docMap.values())
    .sort((a, b) => b.best_score - a.best_score);
}

