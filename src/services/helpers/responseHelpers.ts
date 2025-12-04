/**
 * Response Helper Functions
 * 
 * Shared utilities for transforming and formatting AI responses
 */

import { DocumentMatch, DocumentSnippet, ChatResponse } from '../aiService';
import logger from '../../utils/logger';

/**
 * Search result type for building sources
 */
export interface SearchResultForSource {
  chunk_id: string;
  doc_id?: string;
  s3_url?: string;
  s3_key?: string;
  original_file_name?: string;
  text: string;
  score?: number;
  page_number?: number;
  section_title?: string;
  clause_number?: string;
  source_context?: string;
}

/**
 * Build sources array from search results
 * 
 * @param searchResults - Array of search results to transform
 * @returns Promise resolving to array of source objects
 */
export async function buildSources(
  searchResults: SearchResultForSource[]
): Promise<ChatResponse['sources']> {
  const { generateSourceS3Url, sanitizeSourceText } = await import('../../utils/sourceUtils');
  
  const sources = await Promise.all(searchResults.map(async (result) => {
    // Log chunks that are missing S3 data
    if (!result.s3_url || !result.s3_key) {
      logger.info(`⚠️ Chunk ${result.chunk_id} is missing S3 data:`, {
        chunk_id: result.chunk_id,
        doc_id: result.doc_id,
        has_s3_url: !!result.s3_url,
        has_s3_key: !!result.s3_key,
        s3_url: result.s3_url,
        s3_key: result.s3_key
      });
    }

    // Generate S3 URL, key, and filename using utility
    const { s3Url, s3Key, originalFileName } = await generateSourceS3Url(
      result.doc_id || '',
      result.s3_key,
      result.original_file_name,
      result.chunk_id,
      result.s3_url // Pass existing s3_url to preserve it
    );

    // Sanitize text using utility
    const sanitizedText = sanitizeSourceText(result.text);

    return {
      chunk_id: result.chunk_id,
      doc_id: result.doc_id || '',
      original_file_name: originalFileName,
      s3_url: s3Url || result.s3_url, // Use generated URL or fallback to existing
      s3_key: s3Key,
      text: sanitizedText,
      score: result.score || 0,
      page_number: result.page_number,
      section_title: result.section_title,
      clause_number: result.clause_number,
      source_context: result.source_context
    };
  }));

  logger.info('🔍 Sources being added to response:', {
    sourcesCount: sources.length,
    sourcesWithS3Url: sources.filter(s => s.s3_url).length,
    sourcesWithS3Key: sources.filter(s => s.s3_key).length,
    sampleSource: sources[0] ? {
      chunk_id: sources[0].chunk_id,
      s3_url: sources[0].s3_url,
      s3_key: sources[0].s3_key,
      original_file_name: sources[0].original_file_name
    } : null
  });

  return sources;
}

/**
 * Aggregate document matches from search results
 * Groups results by document and calculates aggregate statistics
 * 
 * @param searchResults - Array of search results to aggregate
 * @returns Array of DocumentMatch objects
 */
export function aggregateDocumentMatches(
  searchResults: SearchResultForSource[]
): DocumentMatch[] {
  const documentMatchesMap = new Map<string, {
    doc_id?: string;
    original_file_name?: string;
    s3_url?: string;
    s3_key?: string;
    bestScore: number;
    totalMatches: number;
    pageNumbersSet: Set<number>;
    topSnippets: DocumentSnippet[];
  }>();

  for (const result of searchResults) {
    const docKey = result?.doc_id || result?.s3_key || result?.original_file_name || result?.chunk_id;
    if (!docKey) continue;

    const entry = documentMatchesMap.get(docKey) ?? {
      doc_id: result.doc_id,
      original_file_name: result.original_file_name,
      s3_url: result.s3_url,
      s3_key: result.s3_key,
      bestScore: typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : 0,
      totalMatches: 0,
      pageNumbersSet: new Set<number>(),
      topSnippets: [] as DocumentSnippet[]
    };

    entry.totalMatches += 1;

    if (typeof result.score === 'number' && Number.isFinite(result.score) && result.score > entry.bestScore) {
      entry.bestScore = result.score;
    }

    if (result.s3_url && !entry.s3_url) {
      entry.s3_url = result.s3_url;
    }

    if (result.s3_key && !entry.s3_key) {
      entry.s3_key = result.s3_key;
    }

    if (result.page_number !== undefined && result.page_number !== null) {
      entry.pageNumbersSet.add(result.page_number);
    }

    if (entry.topSnippets.length < 3 && typeof result.text === 'string' && result.text.length > 0) {
      entry.topSnippets.push({
        chunk_id: result.chunk_id,
        text: result.text,
        score: result.score || 0,
        page_number: result.page_number,
        section_title: result.section_title,
        clause_number: result.clause_number
      });
    }

    documentMatchesMap.set(docKey, entry);
  }

  const documentMatches = Array.from(documentMatchesMap.values())
    .map(entry => ({
      doc_id: entry.doc_id,
      original_file_name: entry.original_file_name,
      s3_url: entry.s3_url,
      s3_key: entry.s3_key,
      bestScore: entry.bestScore,
      totalMatches: entry.totalMatches,
      pageNumbers: Array.from(entry.pageNumbersSet).sort((a, b) => a - b),
      topSnippets: entry.topSnippets
    }))
    .sort((a, b) => (b.totalMatches ?? 0) - (a.totalMatches ?? 0));

  logger.info('📚 Aggregated document matches:', {
    documentCount: documentMatches.length,
    topDocument: documentMatches[0] || null
  });

  return documentMatches;
}

/**
 * Build simple sources array from chunks (without S3 URL generation)
 * Used for quick source building when S3 URLs are already available
 * 
 * @param chunks - Array of chunk objects
 * @returns Array of source objects
 */
export function buildSimpleSources(chunks: Array<{
  chunk_id: string;
  doc_id?: string;
  s3_url?: string;
  s3_key?: string;
  original_file_name?: string;
  text: string;
  score?: number;
  page_number?: number;
  section_title?: string;
  clause_number?: string;
}>): ChatResponse['sources'] {
  return chunks.map(chunk => ({
    chunk_id: chunk.chunk_id || '',
    doc_id: chunk.doc_id || '',
    original_file_name: chunk.original_file_name,
    s3_url: chunk.s3_url,
    s3_key: chunk.s3_key,
    text: chunk.text || '',
    score: chunk.score || 0,
    page_number: chunk.page_number,
    section_title: chunk.section_title,
    clause_number: chunk.clause_number
  }));
}


