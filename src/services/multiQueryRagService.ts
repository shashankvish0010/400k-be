/**
 * Multi-Query RAG Service
 * 
 * Generates multiple query variations and fuses results using RRF
 */

import { MultiQueryOptions, RetrievalResult } from '../types/retrievalStrategies';
import { SearchResult, searchChunksHybrid, searchChunksExhaustive } from './searchService';
import { TaskPlan } from '../types/taskPlanning';
import logger from '../utils/logger';
// ✅ Import utility function
import { isExhaustiveQuery } from '../utils/querySpecUtils';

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
  
  // ✅ FIX: Reduced default from 3 to 2 to avoid OpenSearch "too_many_nested_clauses" error
  // When ACE strategy generates multiple sub-questions, each goes through multi-query retrieval
  // 3 sub-questions × 2 variations × 2 languages = 12 queries (safe)
  // vs 3 sub-questions × 3 variations × 2 languages = 18 queries (exceeds 1024 clause limit)
  logger.info('🔄 Starting multi-query retrieval:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    numVariations: options.numVariations || 2
  });

  try {
    // Check retrieval characteristics
    const characteristics = options.querySpec?.retrievalCharacteristics;
    const shouldExpand = !characteristics?.disableQueryExpansion;
    // ✅ Use utility function instead of inline check
    const requiresExhaustive = isExhaustiveQuery(options.querySpec);
    // ✅ For exhaustive queries, fetch significantly more chunks (at least 2000)
    // For non-exhaustive, use provided maxRetrievalSize or default to 100
    const maxRetrievalSize = requiresExhaustive
      ? Math.max(characteristics?.maxRetrievalSize || 2000, 2000)  // At least 2000 for exhaustive
      : (characteristics?.maxRetrievalSize || options.maxResults || 100);  // Default 100 for normal queries
    const deterministicSort = characteristics?.deterministicSort === true;

    // Generate query variations (skip if expansion is disabled)
    const queryVariations = shouldExpand
      ? await generateQueryVariations(
          query,
          options.taskPlan,
          options.numVariations || 2  // ✅ FIX: Reduced from 3 to 2 to avoid OpenSearch nested clause limit
        )
      : [query]; // Use original query only if expansion is disabled

    logger.info('✅ Generated query variations:', {
      count: queryVariations.length,
      variations: queryVariations,
      expansionDisabled: !shouldExpand,
      exhaustiveRetrieval: requiresExhaustive,
      maxRetrievalSize
    });
    

    // Search with each variation in parallel
    const searchPromises = queryVariations.map(async (variation) => {
      const embedding = await getEmbedding(variation);
      
      // Use exhaustive search if required, otherwise use hybrid
      if (requiresExhaustive) {
        return searchChunksExhaustive(embedding, variation, {
          size: maxRetrievalSize,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          querySpec: options.querySpec
        });
      } else {
        return searchChunksHybrid(embedding, variation, {
          size: maxRetrievalSize,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          querySpec: options.querySpec
        });
      }
    });

    const resultSets = await Promise.all(searchPromises);

    // Fuse results using RRF
    let fusedResults = fuseWithRRF(resultSets);

    // Apply deterministic sorting if needed
    if (deterministicSort) {
      fusedResults = fusedResults.sort((a, b) => {
        // Sort by created_at first, then by _id for consistency
        const aDate = a.created_at || '';
        const bDate = b.created_at || '';
        if (aDate !== bDate) {
          return aDate.localeCompare(bDate);
        }
        const aId = a.chunk_id || a.doc_id || '';
        const bId = b.chunk_id || b.doc_id || '';
        return aId.localeCompare(bId);
      });
    }

    // Limit results (only if not exhaustive)
    // For exhaustive retrieval, use maxRetrievalSize from characteristics if available
    const effectiveMaxSize = requiresExhaustive 
      ? (options.querySpec?.retrievalCharacteristics?.maxRetrievalSize || 5000)  // High limit for exhaustive
      : maxRetrievalSize;
    
    const limitedResults = requiresExhaustive
      ? fusedResults.slice(0, effectiveMaxSize) // Still respect maxRetrievalSize but use higher limit
      : fusedResults.slice(0, maxRetrievalSize);
    
    if (requiresExhaustive) {
      logger.info('✅ Exhaustive retrieval enabled for multi-query - using high limit:', {
        totalChunks: limitedResults.length,
        maxRetrievalSize: effectiveMaxSize
      });
    }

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
 * Generate multilingual query variations
 * Creates translations and semantic variations in both English and Korean
 * ✅ FIX: Reduced default variations from 3 to 2 to avoid OpenSearch nested clause limit
 */
async function generateMultilingualQueryVariations(
  query: string,
  taskPlan?: TaskPlan,
  numVariations: number = 2  // ✅ Reduced from 3 to 2
): Promise<string[]> {
  try {
    const service = await getAIService();
    
    // First, detect the language
    let detectedLang = { language: 'en', confidence: 0.5 };
    try {
      detectedLang = await service.detectLanguage(query);
      logger.info('🌐 Detected query language:', {
        language: detectedLang.language,
        confidence: detectedLang.confidence
      });
    } catch (error) {
      logger.warn('Language detection failed, defaulting to English:', error);
    }
    
    const isEnglish = detectedLang.language === 'en' || detectedLang.language === 'en-US';
    const isKorean = detectedLang.language === 'ko' || detectedLang.language === 'ko-KR';
    
    // Determine target languages for translation
    const targetLanguages: string[] = [];
    if (isEnglish) {
      targetLanguages.push('Korean (한국어)');
    } else if (isKorean) {
      targetLanguages.push('English');
    } else {
      // If neither English nor Korean, still try both
      targetLanguages.push('English', 'Korean (한국어)');
    }
    
    const prompt = `You are a multilingual query expansion assistant for a legal document system that handles both English and Korean documents.

Original query: "${query}"
Detected language: ${detectedLang.language} (confidence: ${detectedLang.confidence})

Generate query variations for document search:
1. ${isEnglish ? 'Provide a Korean translation that preserves the exact meaning and key terms' : isKorean ? 'Provide an English translation that preserves the exact meaning and key terms' : 'Provide translations in both English and Korean'}
2. Generate ${numVariations - (isEnglish || isKorean ? 1 : 2)} additional semantic variations in the original language

CRITICAL REQUIREMENTS:
- Preserve exact part numbers, specifications, and technical terms (e.g., "MS16995-10B", "MS16995-20", "PO2205000065")
- Preserve exact entity names, document types, and identifiers
- Maintain the same intent and information requirements
- For purchase orders (PO), invoices, receipts, use appropriate terminology:
  * English: "purchase order", "PO", "invoice", "receipt"
  * Korean: "구매주문서", "PO", "인보이스", "영수증"
- For delivery dates, use appropriate formats:
  * English: "delivery date", "delivery"
  * Korean: "납기일", "납기"
- For quantities, use appropriate terms:
  * English: "quantity", "ordered quantity", "total quantity"
  * Korean: "수량", "주문 수량", "총 수량"

Return a JSON array of query strings. The first variation should be the translation (if applicable), followed by semantic variations:
["translation or variation 1", "variation 2", "variation 3", ...]

Only return the JSON array, no other text.`;

    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 800, // Increased for multilingual content
      temperature: 0.3 // Lower temperature for more accurate translations
    });

    // Parse JSON response
    const jsonMatch = response.text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const variations = JSON.parse(jsonMatch[0]);
      if (Array.isArray(variations) && variations.length > 0) {
        // Include original query as first variation, then add translations and variations
        const allVariations = [query];
        
        // Add translations and variations, avoiding duplicates
        for (const variation of variations) {
          if (variation && variation.trim() && variation !== query) {
            allVariations.push(variation.trim());
          }
        }
        
        // Return unique variations up to numVariations
        const uniqueVariations = Array.from(new Set(allVariations));
        logger.info('✅ Generated multilingual query variations:', {
          originalLanguage: detectedLang.language,
          totalVariations: uniqueVariations.length,
          variations: uniqueVariations
        });
        
        return uniqueVariations.slice(0, numVariations);
      }
    }
  } catch (error) {
    logger.warn('Failed to generate multilingual query variations with LLM:', error);
  }

  // Fallback: return original query
  return [query];
}

/**
 * Generate query variations using LLM
 * ✅ FIX: Reduced default variations from 3 to 2 to avoid OpenSearch nested clause limit
 */
async function generateQueryVariations(
  query: string,
  taskPlan?: TaskPlan,
  numVariations: number = 2  // ✅ Reduced from 3 to 2
): Promise<string[]> {
  // Check if multilingual expansion is enabled
  const useMultilingual = process.env.ENABLE_MULTILINGUAL_QUERY_EXPANSION === 'true';
  
  if (useMultilingual) {
    try {
      logger.info('🌐 Using multilingual query expansion');
      return await generateMultilingualQueryVariations(query, taskPlan, numVariations);
    } catch (error) {
      logger.warn('Multilingual expansion failed, falling back to standard variations:', error);
      // Continue to standard variations below
    }
  }
  
  // Standard query variation generation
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

