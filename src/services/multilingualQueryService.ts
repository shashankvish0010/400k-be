/**
 * Multilingual Query Service
 * 
 * Handles query translation and multilingual query expansion for bilingual support (English ↔ Korean)
 */

import { chat, ChatResponse } from './aiService';
import { callWithRetry } from '../utils/llmClient';
import logger from '../utils/logger';

export interface MultilingualQueries {
  original: string;
  translated: string;
  originalLanguage: 'en' | 'ko';
  translatedLanguage: 'en' | 'ko';
  queries: string[]; // [original, translated]
}

/**
 * Detect language of a query
 */
export async function detectLanguage(query: string): Promise<'en' | 'ko'> {
  // Simple heuristic: check for Korean characters
  const koreanRegex = /[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/;
  if (koreanRegex.test(query)) {
    return 'ko';
  }
  return 'en';
}

/**
 * Translate query to the other language
 */
export async function translateQuery(
  query: string,
  fromLanguage: 'en' | 'ko',
  toLanguage: 'en' | 'ko'
): Promise<string> {
  if (fromLanguage === toLanguage) {
    return query;
  }

  try {
    const service = await import('./aiService').then(m => m.default);
    
    const translationPrompt = `Translate the following ${fromLanguage === 'en' ? 'English' : 'Korean'} query to ${toLanguage === 'en' ? 'English' : 'Korean'}. 
Preserve all legal terms, names, dates, and technical terminology. Only translate the query structure, not proper nouns or legal terms.

${fromLanguage === 'en' ? 'English' : 'Korean'} query: "${query}"

Return ONLY the translated query, nothing else.`;

    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: translationPrompt }
      ], {
        // Always use OpenAI for translation
        model: process.env.OPENAI_TRANSLATION_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
        temperature: 0.1, // Low temperature for consistent translation
        maxTokens: 200,
        operation: 'translation'
      }),
      'query translation',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    const translated = response.text.trim();
    logger.info('✅ Query translated:', {
      original: query.substring(0, 100),
      translated: translated.substring(0, 100),
      from: fromLanguage,
      to: toLanguage
    });

    return translated;
  } catch (error) {
    logger.warn('⚠️ Failed to translate query, using original:', error);
    return query; // Fallback to original
  }
}

/**
 * Generate multilingual queries (original + translated)
 */
export async function generateMultilingualQueries(query: string): Promise<MultilingualQueries> {
  const originalLanguage = await detectLanguage(query);
  const translatedLanguage = originalLanguage === 'en' ? 'ko' : 'en';

  // Translate query
  const translated = await translateQuery(query, originalLanguage, translatedLanguage);

  return {
    original: query,
    translated,
    originalLanguage,
    translatedLanguage,
    queries: [query, translated]
  };
}

/**
 * Expand queries for multilingual search
 * Returns array of queries to search with
 */
export async function expandQueriesForMultilingualSearch(queries: string[]): Promise<string[]> {
  const expandedQueries: string[] = [];
  const processedQueries = new Set<string>();

  for (const query of queries) {
    // Add original query
    if (!processedQueries.has(query.toLowerCase())) {
      expandedQueries.push(query);
      processedQueries.add(query.toLowerCase());
    }

    // Generate multilingual version
    const multilingual = await generateMultilingualQueries(query);
    
    // Add translated query if different
    if (multilingual.translated.toLowerCase() !== query.toLowerCase() && 
        !processedQueries.has(multilingual.translated.toLowerCase())) {
      expandedQueries.push(multilingual.translated);
      processedQueries.add(multilingual.translated.toLowerCase());
    }
  }

  logger.info('✅ Multilingual query expansion:', {
    originalCount: queries.length,
    expandedCount: expandedQueries.length,
    queries: expandedQueries.map(q => q.substring(0, 50))
  });

  return expandedQueries;
}


