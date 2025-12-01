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
import { SearchResult, searchChunksHybrid } from './searchService';
import { getDirectQuestionExtractionPrompt, getSubQuestionGenerationPrompt } from '../prompts/aceStrategyPrompts';
import { embed, chat, ChatResponse } from './aiService';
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

  // Combine all questions (direct + sub-questions)
  const allQuestions = [directQuestion, ...subQuestions];
  const queriesUsed: string[] = [];
  const retrievalCounts: Record<string, number> = {};

  // Perform parallel RAG retrieval for all questions
  const retrievalPromises = allQuestions.map(async (question) => {
    try {
      // Generate embedding for question
      const embeddingResult = await embed(question);
      const queryVector = Array.isArray(embeddingResult) 
        ? embeddingResult[0].vector 
        : embeddingResult.vector;

      // Perform hybrid search
      const searchResults = await searchChunksHybrid(
        queryVector,
        question,
        {
          size: options.maxResults || 20,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore || 0.5, // Lower threshold for ACE
          querySpec: undefined // Don't use query spec for sub-questions
        }
      );

      queriesUsed.push(question);
      retrievalCounts[question] = searchResults.length;

      logger.info(`✅ ACE retrieval for question "${question.substring(0, 50)}...":`, {
        resultCount: searchResults.length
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


