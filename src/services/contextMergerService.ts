/**
 * Context Merger Service
 * 
 * Intelligently merges and deduplicates chunks from multiple retrieval strategies
 */

import { RetrievalResult, MergedRetrievalResult } from '../types/retrievalStrategies';
import { SearchResult } from './searchService';
import logger from '../utils/logger';

/**
 * Options for merging retrieval results
 */
export interface MergeOptions {
  preserveStrategyMetadata?: boolean; // Keep track of which strategy found each chunk
  deduplicationKey?: 'chunk_id' | 'doc_id' | 'both'; // How to deduplicate
}

/**
 * Merge multiple retrieval results into a single result
 */
export function mergeRetrievalResults(
  results: RetrievalResult[],
  options: MergeOptions = {}
): MergedRetrievalResult {
  const startTime = Date.now();
  const { preserveStrategyMetadata = true, deduplicationKey = 'chunk_id' } = options;

  logger.info('🔄 Starting context merge:', {
    resultCount: results.length,
    totalChunksBefore: results.reduce((sum, r) => sum + r.chunks.length, 0),
    strategies: results.map(r => r.strategy)
  });

  // Collect all chunks from all results
  const allChunks: SearchResult[] = [];
  const originalChunkCounts: { primary: number; ace: number } = {
    primary: 0,
    ace: 0
  };

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    // First result is typically primary, subsequent results might be ACE
    if (i === 0) {
      originalChunkCounts.primary = result.chunks.length;
    } else {
      originalChunkCounts.ace = result.chunks.length;
    }
    allChunks.push(...result.chunks);
  }

  // Deduplicate chunks
  const { uniqueChunks, duplicatesRemoved } = deduplicateChunks(allChunks, deduplicationKey);

  // Build document summary from merged chunks
  const documents = buildDocumentSummary(uniqueChunks);

  // Collect all strategies used
  const strategiesUsed = results.map(r => r.strategy || 'unknown').filter((v, i, a) => a.indexOf(v) === i);

  const mergeTime = Date.now() - startTime;

  logger.info('✅ Context merge complete:', {
    chunksBefore: allChunks.length,
    chunksAfter: uniqueChunks.length,
    duplicatesRemoved,
    uniqueDocuments: documents.length,
    mergeTime
  });

  // Use the first result as base (usually primary strategy)
  const baseResult = results[0];

  return {
    ...baseResult,
    chunks: uniqueChunks,
    documents,
    totalCount: uniqueChunks.length,
    searchTime: baseResult.searchTime + mergeTime,
    strategy: baseResult.strategy,
    metadata: {
      ...baseResult.metadata
      // strategiesUsed is only in mergeMetadata, not in metadata
    },
    mergeMetadata: {
      originalChunkCounts,
      mergedChunkCount: uniqueChunks.length,
      uniqueDocuments: documents.length,
      duplicatesRemoved,
      strategiesUsed
    }
  };
}

/**
 * Deduplicate chunks by chunk_id or doc_id
 * Keeps the chunk with the highest score when duplicates are found
 */
export function deduplicateChunks(
  chunks: SearchResult[],
  key: 'chunk_id' | 'doc_id' | 'both' = 'chunk_id'
): {
  uniqueChunks: SearchResult[];
  duplicatesRemoved: number;
} {
  const chunkMap = new Map<string, SearchResult>();
  let duplicatesRemoved = 0;

  for (const chunk of chunks) {
    let mapKey: string;

    if (key === 'chunk_id') {
      mapKey = chunk.chunk_id || '';
    } else if (key === 'doc_id') {
      mapKey = chunk.doc_id || '';
    } else {
      // 'both' - use combination of chunk_id and doc_id
      mapKey = `${chunk.chunk_id || ''}_${chunk.doc_id || ''}`;
    }

    if (!mapKey) {
      // If no key, add anyway (shouldn't happen but handle gracefully)
      chunkMap.set(`no-key-${chunkMap.size}`, chunk);
      continue;
    }

    const existing = chunkMap.get(mapKey);
    const currentScore = chunk.score ?? 0;

    if (!existing) {
      // First occurrence, add it
      chunkMap.set(mapKey, chunk);
    } else {
      // Duplicate found, keep the one with higher score
      const existingScore = existing.score ?? 0;
      if (currentScore > existingScore) {
        chunkMap.set(mapKey, chunk);
        duplicatesRemoved++;
      } else {
        duplicatesRemoved++;
      }
    }
  }

  return {
    uniqueChunks: Array.from(chunkMap.values()),
    duplicatesRemoved
  };
}

/**
 * Build document summary from chunks
 * Groups chunks by document and calculates document-level metrics
 */
export function buildDocumentSummary(
  chunks: SearchResult[]
): Array<{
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

  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    const docName = chunk.original_file_name || docId;
    const score = chunk.score ?? 0;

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

  // Sort by best score (descending)
  return Array.from(docMap.values())
    .sort((a, b) => b.best_score - a.best_score);
}

