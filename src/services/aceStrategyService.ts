import { DirectQuestionResult, SubQuestionResult, AceRetrievalOptions, AceRetrievalResult } from '../types/aceStrategy';
import { SearchResult, searchChunksHybrid, searchChunksExhaustive } from './searchService';
import { getDirectQuestionExtractionPrompt, getSubQuestionGenerationPrompt } from '../prompts/aceStrategyPrompts';
import { embed, chat, ChatResponse, detectLanguage, translateText } from './aiService';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { isCircuitOpen, recordSuccess, recordFailure } from '../utils/circuitBreaker';
import { callWithRetry } from '../utils/llmClient';
import { transformQuery } from './queryTransformationService';
import logger from '../utils/logger';
// ✅ Import utilities and constants
import { isExhaustiveQuery } from '../utils/querySpecUtils';
import { enrichQuerySpecWithCharacteristics } from './helpers/querySpecHelpers';
import { logExhaustiveFlagStatus, logQuerySpecCharacteristics } from './helpers/loggingHelpers';
import { deduplicateQuestionsForACE } from '../utils/semanticDeduplication';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Extract direct question from complex query
 */
export async function extractDirectQuestion(query: string): Promise<DirectQuestionResult> {
  try {
    const service = await getAIService();
    const prompt = getDirectQuestionExtractionPrompt(query);

    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);

    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        maxTokens: 300,
        temperature: 0.1,
        operation: 'query-analysis'
      }),
      'ACE direct question extraction',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      logger.info('✅ Direct question extracted:', {
        original: query.substring(0, 100),
        directQuestion: parsed.directQuestion,
        removedReferences: parsed.removedReferences,
        confidence: parsed.confidence
      });
      return {
        directQuestion: parsed.directQuestion || query,
        removedReferences: parsed.removedReferences || [],
        confidence: parsed.confidence || 0.8
      };
    }
  } catch (error) {
    logger.warn('Failed to extract direct question with LLM, using original query:', error);
  }

  // Fallback: return original query
  return {
    directQuestion: query,
    removedReferences: [],
    confidence: 0.5
  };
}

/**
 * Extract direct question and sub-questions in a single LLM call
 * Combines extractDirectQuestion and generateSubQuestions to reduce API calls
 */
export async function extractDirectQuestionAndSubQuestions(query: string): Promise<{
  directQuestion: string;
  removedReferences: string[];
  subQuestions: string[];
  questionTypes: string[];
  reasoning: string;
  confidence: number;
}> {
  const featureName = 'combined_ace_extraction';

  // Check circuit breaker
  if (isCircuitOpen(featureName)) {
    logger.warn('Circuit breaker open for combined ACE extraction, falling back to separate calls');
    throw new Error('Circuit breaker open');
  }

  try {
    const service = await getAIService();

    const prompt = `You are an intelligent query analyzer. Analyze the following query and extract:
1. The direct question (core intent without references to previous results)
2. Sub-questions that explore different aspects of the query for robust retrieval

Query: "${query}"

Return a JSON object with this structure:
{
  "directQuestion": "the core question without references to previous results",
  "removedReferences": ["list of removed references or context"],
  "subQuestions": ["question 1", "question 2", "question 3"],
  "questionTypes": ["type1", "type2", "type3"],
  "reasoning": "brief explanation of the extraction",
  "confidence": 0.9
}

Guidelines:
- Direct question should be self-contained and clear
- Sub-questions should explore different angles (synonyms, related concepts, specific aspects)
- Question types: "direct-fact", "synonym-variation", "aspect-specific", "super-simple", etc.
- Generate ONLY 2 sub-questions (to avoid OpenSearch nested clause limit)

Return ONLY valid JSON, no other text.`;

    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);

    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        maxTokens: 800,
        temperature: 0.2,
        operation: 'query-analysis'
      }),
      'ACE combined extraction',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      // ✅ FIX: Limit to max 2 sub-questions to avoid OpenSearch "too_many_nested_clauses" error
      const limitedSubQuestions = (parsed.subQuestions || []).slice(0, 2);

      logger.info('✅ Combined ACE extraction complete:', {
        directQuestion: parsed.directQuestion,
        subQuestionsCount: limitedSubQuestions.length,
        originalCount: parsed.subQuestions?.length || 0,
        confidence: parsed.confidence
      });

      if (parsed.subQuestions?.length > 2) {
        logger.warn(`⚠️ Truncated ${parsed.subQuestions.length} sub-questions to 2 to avoid OpenSearch nested clause limit`);
      }

      recordSuccess(featureName);

      return {
        directQuestion: parsed.directQuestion || query,
        removedReferences: parsed.removedReferences || [],
        subQuestions: limitedSubQuestions,
        questionTypes: parsed.questionTypes?.slice(0, 2) || [],
        reasoning: parsed.reasoning || 'Combined extraction',
        confidence: parsed.confidence || 0.8
      };
    }

    throw new Error('No JSON found in response');
  } catch (error) {
    recordFailure(featureName);
    logger.warn('Failed combined ACE extraction, falling back to separate calls:', error);
    throw error;
  }
}

/**
 * Generate sub-questions for robust retrieval
 */
export async function generateSubQuestions(query: string, directQuestion: string): Promise<SubQuestionResult> {
  try {
    const service = await getAIService();
    const prompt = getSubQuestionGenerationPrompt(query, directQuestion);

    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);

    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        maxTokens: 500,
        temperature: 0.2,
        operation: 'query-analysis'
      }),
      'ACE sub-question generation',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);

      // ✅ FIX: Limit to max 2 sub-questions to avoid OpenSearch "too_many_nested_clauses" error
      const limitedSubQuestions = (parsed.subQuestions || []).slice(0, 2);

      logger.info('✅ Sub-questions generated:', {
        count: limitedSubQuestions.length,
        originalCount: parsed.subQuestions?.length || 0,
        questionTypes: parsed.questionTypes?.slice(0, 2),
        reasoning: parsed.reasoning
      });

      if (parsed.subQuestions?.length > 2) {
        logger.warn(`⚠️ Truncated ${parsed.subQuestions.length} sub-questions to 2 to avoid OpenSearch nested clause limit`);
      }

      return {
        subQuestions: limitedSubQuestions,
        questionTypes: parsed.questionTypes?.slice(0, 2) || [],
        reasoning: parsed.reasoning || 'Generated sub-questions for robust retrieval'
      };
    }
  } catch (error) {
    logger.warn('Failed to generate sub-questions with LLM:', error);
  }

  // Fallback: generate simple variations
  const fallbackQuestions = [
    directQuestion,
    directQuestion.toLowerCase(),
    directQuestion.replace(/\?/g, '')
  ].filter((q, i, arr) => arr.indexOf(q) === i); // Remove duplicates

  return {
    subQuestions: fallbackQuestions,
    questionTypes: ['direct-fact', 'super-simple', 'super-simple'],
    reasoning: 'Fallback: using direct question variations'
  };
}

// Cache for language detection to avoid repeated calls
const languageDetectionCache = new Map<string, { language: string; confidence: number; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Translate query to Korean if it's in English (for better matching with Korean documents)
 * Uses a custom prompt to preserve technical terms like part numbers, PO numbers, etc.
 */
async function translateQueryIfNeeded(question: string): Promise<string> {
  // Check if multilingual translation is enabled
  const enableTranslation = process.env.ENABLE_ACE_QUERY_TRANSLATION === 'true';

  if (!enableTranslation) {
    return question;
  }

  try {
    // Check cache first
    const cached = languageDetectionCache.get(question);
    const now = Date.now();
    let langResult;

    if (cached && (now - cached.timestamp) < CACHE_TTL) {
      logger.debug('Using cached language detection:', {
        question: question.substring(0, 50),
        language: cached.language
      });
      langResult = cached;
    } else {
      const service = await getAIService();

      // Detect language with timeout and retry logic
      try {
        langResult = await Promise.race([
          detectLanguage(question),
          new Promise<{ language: string; confidence: number }>((_, reject) =>
            setTimeout(() => reject(new Error('Language detection timeout')), 5000)
          )
        ]);

        // Cache the result
        languageDetectionCache.set(question, {
          language: langResult.language,
          confidence: langResult.confidence,
          timestamp: now
        });

        // Clean old cache entries (keep only last 100)
        if (languageDetectionCache.size > 100) {
          const entries = Array.from(languageDetectionCache.entries());
          entries.sort((a, b) => b[1].timestamp - a[1].timestamp);
          languageDetectionCache.clear();
          entries.slice(0, 100).forEach(([key, value]) => {
            languageDetectionCache.set(key, value);
          });
        }
      } catch (error) {
        logger.warn('Language detection failed or timed out, using fallback:', error);
        // Use simple heuristic: check for Korean characters
        const hasKorean = /[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/.test(question);
        langResult = {
          language: hasKorean ? 'ko' : 'en',
          confidence: 0.5
        };
      }
    }

    const isEnglish = langResult.language === 'en' || langResult.language === 'en-US';

    if (!isEnglish) {
      logger.debug('Query is not in English, skipping translation:', {
        language: langResult.language
      });
      return question;
    }

    logger.info('🌐 Translating English query to Korean for better document matching:', {
      originalQuery: question.substring(0, 100),
      detectedLanguage: langResult.language
    });

    // Get AI service for translation
    const service = await getAIService();

    // Use custom translation with technical term preservation
    const systemPrompt = `You are a professional translator specializing in legal and business documents. Translate the following query from English to Korean.

CRITICAL REQUIREMENTS:
- Preserve EXACT part numbers, specifications, and technical codes (e.g., "MS16995-10B", "MS16995-20", "PO2205000065")
- Preserve EXACT document identifiers, case numbers, and reference codes
- Use appropriate Korean business/legal terminology:
  * "purchase order" or "PO" → "구매주문서" or "PO"
  * "delivery date" → "납기일"
  * "ordered quantity" or "quantity" → "주문 수량" or "수량"
  * "invoice" → "인보이스"
  * "receipt" → "영수증"
- Maintain the same intent and information requirements
- Use natural, fluent Korean

Only return the translated text, nothing else.`;

    // Always use OpenAI for translation (do not rely on AI_TYPE default)
    const translationModel =
      process.env.OPENAI_TRANSLATION_MODEL ||
      process.env.OPENAI_MODEL ||
      'gpt-4o-mini';

    const response = await service.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: question }
    ], {
      model: translationModel,
      temperature: 0.1, // Low temperature for accurate translation
      maxTokens: 500,
      operation: 'translation'
    });

    const translatedText = response.text.trim();

    logger.info('✅ Query translated to Korean:', {
      originalLength: question.length,
      translatedLength: translatedText.length,
      translatedQuery: translatedText.substring(0, 100)
    });

    return translatedText;
  } catch (error) {
    logger.warn('Failed to translate query, using original:', error);
    return question;
  }
}

/**
 * Perform ACE retrieval with direct question and sub-questions
 */
export async function aceRetrieve(
  query: string,
  directQuestion: string,
  subQuestions: string[],
  options: AceRetrievalOptions
): Promise<AceRetrievalResult> {
  const startTime = Date.now();

  logger.info('🔄 Starting ACE retrieval:', {
    query: query.substring(0, 100),
    directQuestion: directQuestion.substring(0, 100),
    subQuestionCount: subQuestions.length,
    maxResults: options.maxResults
  });

  // Translate direct question to Korean if needed
  const translatedDirectQuestion = await translateQueryIfNeeded(directQuestion);

  // Translate sub-questions to Korean if needed
  const translatedSubQuestions = await Promise.all(
    subQuestions.map(q => translateQueryIfNeeded(q))
  );

  // ✅ FIX: Deduplicate questions AFTER translation to catch redundant searches
  // This prevents the issue where 3 Korean-translated questions all retrieve the same chunks
  const allQuestionsBeforeDedup = [translatedDirectQuestion, ...translatedSubQuestions];

  logger.info('🔄 Deduplicating ACE questions before search:', {
    beforeDedup: allQuestionsBeforeDedup.length,
    isExhaustive: isExhaustiveQuery(options.querySpec)
  });

  const allQuestions = await deduplicateQuestionsForACE(
    allQuestionsBeforeDedup,
    isExhaustiveQuery(options.querySpec) || false
  );

  if (allQuestions.length < allQuestionsBeforeDedup.length) {
    const savedCalls = allQuestionsBeforeDedup.length - allQuestions.length;
    const savedSeconds = savedCalls * 2.5; // Estimate ~2.5s per OpenSearch call
    logger.info(`✅ Semantic deduplication saved ${savedCalls} OpenSearch calls (~${savedSeconds.toFixed(1)}s)`, {
      beforeDedup: allQuestionsBeforeDedup.length,
      afterDedup: allQuestions.length
    });
  }

  const queriesUsed: string[] = [];
  const retrievalCounts: Record<string, number> = {};

  // Transform each question to extract entities and create QuerySpec for better filtering
  logger.info('🔄 Transforming ACE questions to extract entities...');

  const transformedQuestions = await Promise.all(
    allQuestions.map(async (question, index) => {
      try {
        // Transform query to extract entities (parties, dates, part numbers, etc.)
        const querySpec = await transformQuery(question, undefined, true);
        logger.debug(`✅ Transformed question ${index + 1}/${allQuestions.length} "${question.substring(0, 50)}...":`, {
          intent: querySpec.intent,
          hasParties: (querySpec.parties?.length || 0) > 0,
          hasDates: !!querySpec.date_range,
          hasTopics: (querySpec.topics?.length || 0) > 0
        });
        return { question, querySpec };
      } catch (error) {
        logger.warn(`⚠️ Failed to transform question ${index + 1}/${allQuestions.length} "${question.substring(0, 50)}...", using without QuerySpec:`, {
          error: error instanceof Error ? error.message : String(error),
          questionLength: question.length,
          questionPreview: question.substring(0, 100)
        });
        return { question, querySpec: undefined };
      }
    })
  );

  // ✅ CRITICAL: Get retrieval characteristics from original QuerySpec FIRST
  const originalCharacteristics = options.querySpec?.retrievalCharacteristics;
  const originalRequiresExhaustive = isExhaustiveQuery(options.querySpec);

  // ✅ Use logging helper for consistent format
  logQuerySpecCharacteristics(options.querySpec, {
    context: 'ACE original QuerySpec'
  });

  // ✅ CRITICAL: Merge original QuerySpec characteristics into each transformed QuerySpec
  // Use helper function instead of inline logic
  const enrichedQuestions = transformedQuestions.map(({ question, querySpec }, index) => {
    if (!querySpec) {
      // ✅ Log if QuerySpec is actually missing (transformation failed)
      logger.warn(`⚠️ Sub-question ${index + 1} has no QuerySpec (transformation failed), will use original:`, {
        question: question.substring(0, 50),
        willUseOriginalCharacteristics: !!originalCharacteristics
      });
      return { question, querySpec: undefined };
    }

    // QuerySpec exists - enrich it if we have original characteristics
    if (originalCharacteristics) {
      // ✅ Use helper function for characteristic merging
      const enriched = enrichQuerySpecWithCharacteristics(
        querySpec,
        originalCharacteristics,
        { question, index }
      );
      return { question, querySpec: enriched };
    } else {
      // QuerySpec exists but no original characteristics to merge - use as-is
      logger.debug(`ℹ️ Sub-question ${index + 1} has QuerySpec but no original characteristics to merge, using transformed QuerySpec as-is:`, {
        question: question.substring(0, 50),
        hasQuerySpec: !!querySpec
      });
      return { question, querySpec };
    }
  });

  // ✅ Now check retrieval characteristics AFTER merge
  // Use the first enriched QuerySpec or fallback to original
  const characteristics = enrichedQuestions[0]?.querySpec?.retrievalCharacteristics || originalCharacteristics;
  const requiresExhaustive = isExhaustiveQuery(enrichedQuestions[0]?.querySpec) || originalRequiresExhaustive;

  // ✅ Use logging helper for exhaustive flag status
  logExhaustiveFlagStatus(
    enrichedQuestions[0]?.querySpec || options.querySpec,
    originalRequiresExhaustive,
    requiresExhaustive,
    {
      enrichedQuestionCount: enrichedQuestions.length,
      validation: {
        flagPreserved: originalRequiresExhaustive === requiresExhaustive,
        flagAdded: !originalRequiresExhaustive && requiresExhaustive,
        flagLost: originalRequiresExhaustive && !requiresExhaustive
      }
    }
  );

  // ✅ Validate that all enriched questions have characteristics
  const questionsWithCharacteristics = enrichedQuestions.filter(eq => eq.querySpec?.retrievalCharacteristics).length;
  logger.info('✅ QuerySpec characteristics validation:', {
    totalQuestions: enrichedQuestions.length,
    questionsWithCharacteristics,
    questionsWithoutCharacteristics: enrichedQuestions.length - questionsWithCharacteristics,
    allHaveExhaustiveFlag: enrichedQuestions.every(eq =>
      isExhaustiveQuery(eq.querySpec) === requiresExhaustive
    )
  });

  // ✅ For exhaustive queries, fetch significantly more chunks (at least 2000)
  // For non-exhaustive, use provided maxRetrievalSize or default to 200 (increased from 100)
  const maxRetrievalSize = requiresExhaustive
    ? Math.max(characteristics?.maxRetrievalSize || 2000, 2000)  // At least 2000 for exhaustive
    : (characteristics?.maxRetrievalSize || options.maxResults || 200);  // Default 200 for normal queries (increased from 100)
  const disableExpansion = characteristics?.disableQueryExpansion === true;

  // ✅ Log size calculation reasoning
  logger.info('📊 ACE size calculation:', {
    requiresExhaustive,
    maxRetrievalSize,
    calculation: requiresExhaustive
      ? `exhaustive=true → using max(${characteristics?.maxRetrievalSize || 2000}, 2000) = ${maxRetrievalSize}`
      : `exhaustive=false → using maxRetrievalSize=${characteristics?.maxRetrievalSize || 'N/A'} || options.maxResults=${options.maxResults || 'N/A'} || 200 = ${maxRetrievalSize}`,
    optionsMaxResults: options.maxResults,
    characteristicsMaxRetrievalSize: characteristics?.maxRetrievalSize
  });

  // If expansion is disabled, skip ACE rewriting for exact codes
  // But still use ACE for the main query structure
  const shouldUseACE = !disableExpansion || !characteristics?.hasExactCodes || characteristics.hasExactCodes.length === 0;

  // ✅ CRITICAL: ALWAYS use the original `query` parameter (English) for search, NOT querySpec.query_text
  // The querySpec.query_text may have been translated to Korean, but we need English for OpenSearch
  // The `query` parameter is the original user query in English, which is what we need for search

  // ✅ SAFETY CHECK: Ensure query parameter is not empty
  if (!query || query.trim().length === 0) {
    logger.error('❌ CRITICAL: query parameter is empty in ACE retrieval!', {
      query: query,
      querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
      hasQuerySpec: !!options.querySpec
    });
    throw new Error('Query parameter is required for ACE retrieval');
  }

  const originalQuery = query; // ✅ ALWAYS use the original query parameter (English)

  logger.info('🔍 ACE retrieval query selection:', {
    providedQuery: query.substring(0, 100),
    querySpecQueryText: options.querySpec?.query_text?.substring(0, 100) || 'MISSING',
    originalQuery: originalQuery.substring(0, 100),
    isQuerySpecKorean: options.querySpec?.query_text ? /[\uAC00-\uD7A3]/.test(options.querySpec.query_text) : false,
    usingOriginalQueryParam: true // ✅ Always using original query parameter
  });

  // Perform parallel RAG retrieval for all questions with their QuerySpecs
  // ✅ Use enrichedQuestions which have merged characteristics
  const retrievalPromises = enrichedQuestions.map(async ({ question, querySpec }) => {
    try {
      // ✅ CRITICAL: ALWAYS use original English query parameter for search, NOT translated Korean question
      // The translated question is only for entity extraction, but search MUST use original English
      // querySpec.query_text may be Korean, so we ignore it and use the original `query` parameter
      const searchQuery = originalQuery; // ✅ ALWAYS use original English query, never querySpec.query_text

      logger.info('🔍 ACE search query selection:', {
        translatedQuestion: question, // FULL text, not truncated
        querySpecQueryText: querySpec?.query_text || 'MISSING', // FULL text
        originalQuery: originalQuery, // FULL text
        finalSearchQuery: searchQuery, // FULL text - this is what will be used
        usingOriginal: searchQuery === originalQuery,
        isKorean: /[\uAC00-\uD7A3]/.test(searchQuery), // Detect if Korean
        queryLength: searchQuery.length
      });

      // Generate embedding for original English query (not translated Korean question)
      const embeddingResult = await embed(searchQuery);
      const queryVector = Array.isArray(embeddingResult)
        ? embeddingResult[0].vector
        : embeddingResult.vector;

      // ✅ QuerySpec already has merged characteristics from enrichment step above
      // Just use it directly, or fallback to original if missing
      let mergedQuerySpec = querySpec || options.querySpec;

      // ✅ Validate that exhaustive flag is preserved - use helper if needed
      if (originalRequiresExhaustive && mergedQuerySpec && !isExhaustiveQuery(mergedQuerySpec)) {
        logger.warn('⚠️ Exhaustive flag lost in QuerySpec merge, forcing it:', {
          originalExhaustive: originalRequiresExhaustive,
          mergedExhaustive: isExhaustiveQuery(mergedQuerySpec)
        });
        // ✅ Use helper function to enrich with exhaustive flag
        if (mergedQuerySpec && originalCharacteristics) {
          mergedQuerySpec = enrichQuerySpecWithCharacteristics(
            mergedQuerySpec,
            { ...originalCharacteristics, requiresExhaustiveRetrieval: true },
            { question }
          );
        }
      }

      // Use exhaustive search if required, otherwise hybrid
      const searchFunction = requiresExhaustive ? searchChunksExhaustive : searchChunksHybrid;

      // ✅ CRITICAL: Perform search with original English query, not translated Korean question
      logger.info(`🔍 ACE search with size=${maxRetrievalSize} (exhaustive=${requiresExhaustive}):`, {
        searchQuery: searchQuery.substring(0, 100),
        maxRetrievalSize,
        requiresExhaustive,
        searchFunction: requiresExhaustive ? 'exhaustive' : 'hybrid'
      });

      const searchResults = await searchFunction(
        queryVector,
        searchQuery, // Use original English query, not translated question
        {
          size: maxRetrievalSize,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore || 0.5, // Lower threshold for ACE
          querySpec: mergedQuerySpec, // Use merged QuerySpec with characteristics
          chunksIndex: options.chunksIndex
        }
      );

      queriesUsed.push(searchQuery); // Track which query was actually used
      retrievalCounts[searchQuery] = searchResults.length;

      logger.info(`✅ ACE retrieval for question "${question.substring(0, 50)}...":`, {
        resultCount: searchResults.length,
        hasQuerySpec: !!querySpec,
        extractedEntities: querySpec ? {
          parties: querySpec.parties?.length || 0,
          dates: !!querySpec.date_range,
          topics: querySpec.topics?.length || 0
        } : null
      });

      return searchResults;
    } catch (error) {
      logger.warn(`Failed to retrieve for question "${question.substring(0, 50)}...":`, error);
      retrievalCounts[question] = 0;
      return [];
    }
  });

  // Wait for all retrievals to complete
  const allResults = await Promise.all(retrievalPromises);

  // Flatten and combine all results
  const combinedChunks: SearchResult[] = [];
  for (const results of allResults) {
    combinedChunks.push(...results);
  }

  // Deduplicate by chunk_id (keep highest score)
  const chunkMap = new Map<string, SearchResult>();
  for (const chunk of combinedChunks) {
    const existing = chunkMap.get(chunk.chunk_id || '');
    if (!existing || (chunk.score ?? 0) > (existing.score ?? 0)) {
      chunkMap.set(chunk.chunk_id || '', chunk);
    }
  }

  // Use the requiresExhaustive already declared above (line 323)
  // Calculate maxResults based on exhaustive flag
  const maxResults = requiresExhaustive
    ? (characteristics?.maxRetrievalSize || 5000)  // High limit for exhaustive
    : (options.maxResults || 100);  // Increased default from 50 to 100

  const uniqueChunks = Array.from(chunkMap.values())
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  // Only slice if not exhaustive retrieval
  const finalChunks = requiresExhaustive
    ? uniqueChunks  // Keep all chunks for exhaustive retrieval
    : uniqueChunks.slice(0, maxResults);

  if (requiresExhaustive) {
    logger.info('✅ Exhaustive retrieval enabled for ACE - keeping all chunks:', {
      totalChunks: finalChunks.length,
      maxRetrievalSize: options.querySpec?.retrievalCharacteristics?.maxRetrievalSize
    });
  }

  // Build document summary
  const docMap = new Map<string, { doc_id: string; doc_name: string; chunk_count: number; best_score: number }>();
  for (const chunk of uniqueChunks) {
    if (!chunk.doc_id) continue;

    const existing = docMap.get(chunk.doc_id);
    if (!existing) {
      docMap.set(chunk.doc_id, {
        doc_id: chunk.doc_id,
        doc_name: chunk.original_file_name || chunk.doc_id,
        chunk_count: 1,
        best_score: chunk.score ?? 0
      });
    } else {
      existing.chunk_count++;
      if ((chunk.score ?? 0) > existing.best_score) {
        existing.best_score = chunk.score ?? 0;
      }
    }
  }

  const searchTime = Date.now() - startTime;

  logger.info('✅ ACE retrieval complete:', {
    totalChunks: finalChunks.length,
    uniqueDocuments: docMap.size,
    searchTime,
    queriesUsed: queriesUsed.length,
    exhaustiveRetrieval: requiresExhaustive
  });

  return {
    chunks: finalChunks,
    documents: Array.from(docMap.values()),
    totalCount: finalChunks.length,
    searchTime,
    queriesUsed,
    metadata: {
      directQuestion,
      subQuestions,
      retrievalCounts,
      exhaustiveRetrieval: requiresExhaustive
    }
  };
}


