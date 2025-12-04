/**
 * ACE Strategy Service
 * 
 * ACE (Analysis, Context Extraction) Strategy for robust document retrieval
 * Extracts direct questions, generates sub-questions, and performs parallel RAG retrieval
 * 
 * Note: ACE is now integrated as a search strategy step within the task strategy system.
 * The core functions (extractDirectQuestion, generateSubQuestions, aceRetrieve) are used
 * by the recursive RAG service when executing ACE strategy steps.
 */

import { DirectQuestionResult, SubQuestionResult, AceRetrievalOptions, AceRetrievalResult } from '../types/aceStrategy';
import { SearchResult, searchChunksHybrid, searchChunksExhaustive } from './searchService';
import { getDirectQuestionExtractionPrompt, getSubQuestionGenerationPrompt } from '../prompts/aceStrategyPrompts';
import { embed, chat, ChatResponse, detectLanguage, translateText } from './aiService';
import { callWithRetry } from '../utils/llmClient';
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
        temperature: 0.1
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
        temperature: 0.2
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
      logger.info('✅ Sub-questions generated:', {
        count: parsed.subQuestions?.length || 0,
        questionTypes: parsed.questionTypes,
        reasoning: parsed.reasoning
      });
      return {
        subQuestions: parsed.subQuestions || [],
        questionTypes: parsed.questionTypes || [],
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
    const service = await getAIService();
    
    // Detect language
    const langResult = await detectLanguage(question);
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

    const response = await service.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: question }
    ], {
      temperature: 0.1, // Low temperature for accurate translation
      maxTokens: 500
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

  // Combine all questions (use translated versions)
  const allQuestions = [translatedDirectQuestion, ...translatedSubQuestions];
  const queriesUsed: string[] = [];
  const retrievalCounts: Record<string, number> = {};

  // Transform each question to extract entities and create QuerySpec for better filtering
  logger.info('🔄 Transforming ACE questions to extract entities...');
  const { transformQuery } = await import('./queryTransformationService');
  
  const transformedQuestions = await Promise.all(
    allQuestions.map(async (question) => {
      try {
        // Transform query to extract entities (parties, dates, part numbers, etc.)
        const querySpec = await transformQuery(question, undefined, true);
        logger.debug(`✅ Transformed question "${question.substring(0, 50)}...":`, {
          intent: querySpec.intent,
          hasParties: (querySpec.parties?.length || 0) > 0,
          hasDates: !!querySpec.date_range,
          hasTopics: (querySpec.topics?.length || 0) > 0
        });
        return { question, querySpec };
      } catch (error) {
        logger.warn(`⚠️ Failed to transform question "${question.substring(0, 50)}...", using without QuerySpec:`, error);
        return { question, querySpec: undefined };
      }
    })
  );

  // Check retrieval characteristics from options.querySpec
  const characteristics = options.querySpec?.retrievalCharacteristics;
  const requiresExhaustive = characteristics?.requiresExhaustiveRetrieval === true;
  const maxRetrievalSize = characteristics?.maxRetrievalSize || options.maxResults || 20;
  const disableExpansion = characteristics?.disableQueryExpansion === true;
  
  // If expansion is disabled, skip ACE rewriting for exact codes
  // But still use ACE for the main query structure
  const shouldUseACE = !disableExpansion || !characteristics?.hasExactCodes || characteristics.hasExactCodes.length === 0;

  // Perform parallel RAG retrieval for all questions with their QuerySpecs
  const retrievalPromises = transformedQuestions.map(async ({ question, querySpec }) => {
    try {
      // Generate embedding for question
      const embeddingResult = await embed(question);
      const queryVector = Array.isArray(embeddingResult) 
        ? embeddingResult[0].vector 
        : embeddingResult.vector;

      // Merge characteristics from options.querySpec into individual querySpecs
      const mergedQuerySpec = querySpec ? {
        ...querySpec,
        retrievalCharacteristics: characteristics
      } : options.querySpec;

      // Use exhaustive search if required, otherwise hybrid
      const searchFunction = requiresExhaustive ? searchChunksExhaustive : searchChunksHybrid;

      // Perform search with QuerySpec for structured filtering
      const searchResults = await searchFunction(
        queryVector,
        question,
        {
          size: maxRetrievalSize,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore || 0.5, // Lower threshold for ACE
          querySpec: mergedQuerySpec // Use merged QuerySpec with characteristics
        }
      );

      queriesUsed.push(question);
      retrievalCounts[question] = searchResults.length;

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

  const uniqueChunks = Array.from(chunkMap.values())
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, options.maxResults || 50);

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
    totalChunks: uniqueChunks.length,
    uniqueDocuments: docMap.size,
    searchTime,
    queriesUsed: queriesUsed.length
  });

  return {
    chunks: uniqueChunks,
    documents: Array.from(docMap.values()),
    totalCount: uniqueChunks.length,
    searchTime,
    queriesUsed,
    metadata: {
      directQuestion,
      subQuestions,
      retrievalCounts
    }
  };
}


