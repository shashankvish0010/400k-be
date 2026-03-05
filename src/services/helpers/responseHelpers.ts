import { DocumentMatch, DocumentSnippet, ChatResponse } from '../aiService';
import { generateSourceS3Url } from '../../utils/sourceUtils';
import { sanitizeSourceText } from '../../utils/sourceUtils';
import logger from '../../utils/logger';
import {
  calculateDocumentMetrics,
  sortDocumentsByRelevance,
  groupDocumentsByRelevanceTier,  // ✅ FIX: Import grouping function
  RelevanceTier,
  DocumentRankingMetrics,
  isDocumentMentionedInResponse  // ✅ FIX: Import new function
} from '../../utils/documentRanking';
import {
  groupPagesIntoSegments,
  groupChunksBySection,
  PageSegment,
  SectionSegment
} from '../../utils/documentSegmentation';
import {
  verifyChunksContainInformation,
  VerificationResult
} from '../../utils/sourceVerification';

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
  searchResults: SearchResultForSource[],
  bucket?: string
): Promise<ChatResponse['sources']> {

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
      result.s3_url, // Pass existing s3_url to preserve it
      bucket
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
 * Build grouped sources for "Evidence-First" optimized response
 * Groups chunks (proofs) by document to reduce redundant metadata
 */
export async function buildGroupedSources(
  searchResults: SearchResultForSource[],
  bucket?: string
): Promise<import('../aiService').GroupedSource[]> {
  const sources = await buildSources(searchResults, bucket);
  if (!sources || sources.length === 0) return [];

  const groupedMap = new Map<string, import('../aiService').GroupedSource>();

  for (const source of sources) {
    const docId = source.doc_id || 'unknown';

    if (!groupedMap.has(docId)) {
      groupedMap.set(docId, {
        doc_id: docId,
        original_file_name: source.original_file_name,
        s3_url: source.s3_url,
        s3_key: source.s3_key,
        proofs: [],
        bestScore: 0,
        totalMatchCount: 0
      });
    }

    const group = groupedMap.get(docId)!;
    group.proofs.push({
      chunk_id: source.chunk_id,
      text: source.text,
      score: source.score,
      page_number: source.page_number,
      section_title: source.section_title,
      clause_number: source.clause_number
    });

    group.bestScore = Math.max(group.bestScore, source.score);
    group.totalMatchCount += 1;
  }

  return Array.from(groupedMap.values()).sort((a, b) => b.bestScore - a.bestScore);
}

/**
 * Aggregate document matches from search results
 * Groups results by document and calculates aggregate statistics
 * 
 * @param searchResults - Array of search results to aggregate
 * @param options - Optional: llmContextChunkIds and responseText for enhanced ranking
 * @returns Array of DocumentMatch objects (or EnhancedDocumentMatch if options provided)
 */
export function aggregateDocumentMatches(
  searchResults: SearchResultForSource[],
  options?: {
    llmContextChunkIds?: string[];
    responseText?: string;
    useEnhancedRanking?: boolean;
  }
): DocumentMatch[] | EnhancedDocumentMatch[] {
  // ✅ FIX: Use doc_id as primary key to ensure accurate document counting
  // Map: doc_id -> document entry (normalized to prevent duplicates)
  const documentMatchesMap = new Map<string, {
    doc_id?: string;
    original_file_name?: string;
    s3_url?: string;
    s3_key?: string;
    bestScore: number;
    totalMatches: number;
    pageNumbersSet: Set<number>;
    topSnippets: DocumentSnippet[];
    // Track all alternative keys that map to this document
    alternativeKeys: Set<string>;
  }>();

  for (const result of searchResults) {
    // ✅ FIX: Normalize doc_id (trim, lowercase for consistency)
    const normalizedDocId = result?.doc_id?.trim() || null;
    const s3Key = result?.s3_key?.trim() || null;
    const fileName = result?.original_file_name?.trim() || null;
    const chunkId = result?.chunk_id?.trim() || null;

    // ✅ FIX: Use doc_id as primary key, fallback only if truly missing
    // This ensures all chunks from the same document are grouped together
    let primaryKey: string;
    if (normalizedDocId) {
      primaryKey = normalizedDocId;
    } else if (s3Key) {
      primaryKey = s3Key;
    } else if (fileName) {
      primaryKey = fileName;
    } else if (chunkId) {
      primaryKey = chunkId;
    } else {
      continue; // Skip if no key available
    }

    // ✅ FIX: Always use doc_id as the map key if available (even if we used fallback for primaryKey)
    const mapKey = normalizedDocId || primaryKey;

    const entry = documentMatchesMap.get(mapKey) ?? {
      doc_id: normalizedDocId || undefined,
      original_file_name: fileName || result.original_file_name,
      s3_url: result.s3_url,
      s3_key: s3Key || result.s3_key,
      bestScore: typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : 0,
      totalMatches: 0,
      pageNumbersSet: new Set<number>(),
      topSnippets: [] as DocumentSnippet[],
      alternativeKeys: new Set<string>()
    };

    // ✅ FIX: Track alternative keys to detect duplicates
    if (primaryKey !== mapKey) {
      entry.alternativeKeys.add(primaryKey);
    }
    if (s3Key && s3Key !== mapKey) entry.alternativeKeys.add(s3Key);
    if (fileName && fileName !== mapKey) entry.alternativeKeys.add(fileName);

    entry.totalMatches += 1;

    if (typeof result.score === 'number' && Number.isFinite(result.score) && result.score > entry.bestScore) {
      entry.bestScore = result.score;
    }

    // ✅ FIX: Update doc_id if we found it later
    if (normalizedDocId && !entry.doc_id) {
      entry.doc_id = normalizedDocId;
    }

    if (result.s3_url && !entry.s3_url) {
      entry.s3_url = result.s3_url;
    }

    if (s3Key && !entry.s3_key) {
      entry.s3_key = s3Key;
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

    documentMatchesMap.set(mapKey, entry);
  }

  // ✅ FIX: Merge entries that have the same doc_id but were keyed differently
  const finalMap = new Map<string, typeof documentMatchesMap.values extends () => Iterator<infer T> ? T : never>();

  for (const [key, entry] of documentMatchesMap.entries()) {
    // Use doc_id as the final key if available
    const finalKey = entry.doc_id || key;

    if (finalMap.has(finalKey)) {
      // Merge with existing entry
      const existing = finalMap.get(finalKey)!;
      existing.totalMatches += entry.totalMatches;
      existing.bestScore = Math.max(existing.bestScore, entry.bestScore);
      entry.pageNumbersSet.forEach(p => existing.pageNumbersSet.add(p));
      entry.topSnippets.forEach(s => {
        if (existing.topSnippets.length < 5) {
          existing.topSnippets.push(s);
        }
      });
      if (entry.s3_url && !existing.s3_url) existing.s3_url = entry.s3_url;
      if (entry.s3_key && !existing.s3_key) existing.s3_key = entry.s3_key;
      if (entry.original_file_name && !existing.original_file_name) {
        existing.original_file_name = entry.original_file_name;
      }
      // Merge alternative keys
      entry.alternativeKeys.forEach(k => existing.alternativeKeys.add(k));
    } else {
      finalMap.set(finalKey, entry);
    }
  }

  // Use enhanced ranking if options provided, otherwise use basic ranking
  const useEnhanced = options?.useEnhancedRanking !== false &&
    (options?.llmContextChunkIds || options?.responseText);

  if (useEnhanced) {
    return aggregateDocumentMatchesEnhanced(searchResults, options);
  }

  // Basic ranking (backward compatible)
  const documentMatches = Array.from(finalMap.values())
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
    topDocument: documentMatches[0] || null,
    // ✅ FIX: Log deduplication stats
    deduplicationStats: {
      uniqueDocIds: new Set(documentMatches.map(d => d.doc_id).filter(Boolean)).size,
      totalChunks: searchResults.length,
      documentsWithDocId: documentMatches.filter(d => d.doc_id).length
    }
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

/**
 * Enhanced Document Match with ranking and segmentation
 * Extends base DocumentMatch with additional metadata
 */
export interface EnhancedDocumentMatch extends DocumentMatch {
  relevanceTier: RelevanceTier;
  compositeScore: number;
  pageSegments: PageSegment[];
  sectionSegments?: SectionSegment[];
  verified: boolean;
  verificationResult?: VerificationResult;
  rankingMetrics: DocumentRankingMetrics;
}

/**
 * Enhanced document aggregation with intelligent ranking and segmentation
 * Ranks documents by composite relevance score, not just chunk count
 * Segments documents into relevance tiers
 * Groups pages intelligently
 * Verifies chunks contain information
 * 
 * @param searchResults - Array of search results to aggregate
 * @param options - Optional: llmContextChunkIds and responseText for enhanced ranking
 * @returns Array of EnhancedDocumentMatch objects (or DocumentMatch if options not provided)
 */
export function aggregateDocumentMatchesEnhanced(
  searchResults: SearchResultForSource[],
  options?: {
    llmContextChunkIds?: string[];
    responseText?: string;
    useEnhancedRanking?: boolean;
  }
): EnhancedDocumentMatch[] {
  const {
    llmContextChunkIds = [],
    responseText,
    useEnhancedRanking = true
  } = options || {};

  if (!useEnhancedRanking) {
    // Fallback to basic aggregation
    return aggregateDocumentMatches(searchResults).map(doc => ({
      ...doc,
      relevanceTier: 'relevant' as RelevanceTier,
      compositeScore: doc.bestScore,
      pageSegments: [],
      verified: false,
      rankingMetrics: {
        bestScore: doc.bestScore,
        avgScore: doc.bestScore,
        chunkCount: doc.totalMatches,
        pageCoverage: doc.pageNumbers.length > 0 ? 1 : 0,
        hasExactMatch: doc.bestScore >= 0.95,
        compositeScore: doc.bestScore,
        relevanceTier: 'relevant' as RelevanceTier
      }
    }));
  }

  const llmChunkIdsSet = new Set(llmContextChunkIds);
  // ✅ FIX: Use doc_id as primary key to ensure accurate document counting
  const documentMatchesMap = new Map<string, {
    doc_id?: string;
    original_file_name?: string;
    s3_url?: string;
    s3_key?: string;
    chunks: Array<{
      chunk_id: string;
      text: string;
      score: number;
      page_number?: number;
      section_title?: string;
      clause_number?: string;
      wasUsedInLLM: boolean;
    }>;
    pageNumbersSet: Set<number>;
    // Track all alternative keys that map to this document
    alternativeKeys: Set<string>;
  }>();

  // ✅ FIX: Group chunks by document using normalized doc_id as primary key
  for (const result of searchResults) {
    // ✅ FIX: Normalize doc_id (trim, lowercase for consistency)
    const normalizedDocId = result?.doc_id?.trim() || null;
    const s3Key = result?.s3_key?.trim() || null;
    const fileName = result?.original_file_name?.trim() || null;
    const chunkId = result?.chunk_id?.trim() || null;

    // ✅ FIX: Use doc_id as primary key, fallback only if truly missing
    let primaryKey: string;
    if (normalizedDocId) {
      primaryKey = normalizedDocId;
    } else if (s3Key) {
      primaryKey = s3Key;
    } else if (fileName) {
      primaryKey = fileName;
    } else if (chunkId) {
      primaryKey = chunkId;
    } else {
      continue; // Skip if no key available
    }

    // ✅ FIX: Always use doc_id as the map key if available (even if we used fallback for primaryKey)
    const mapKey = normalizedDocId || primaryKey;

    const entry = documentMatchesMap.get(mapKey) ?? {
      doc_id: normalizedDocId || undefined,
      original_file_name: fileName || result.original_file_name,
      s3_url: result.s3_url,
      s3_key: s3Key || result.s3_key,
      chunks: [],
      pageNumbersSet: new Set<number>(),
      alternativeKeys: new Set<string>()
    };

    // ✅ FIX: Track alternative keys to detect duplicates
    if (primaryKey !== mapKey) {
      entry.alternativeKeys.add(primaryKey);
    }
    if (s3Key && s3Key !== mapKey) entry.alternativeKeys.add(s3Key);
    if (fileName && fileName !== mapKey) entry.alternativeKeys.add(fileName);

    // ✅ FIX: Update doc_id if we found it later
    if (normalizedDocId && !entry.doc_id) {
      entry.doc_id = normalizedDocId;
    }

    if (result.s3_url && !entry.s3_url) {
      entry.s3_url = result.s3_url;
    }

    if (s3Key && !entry.s3_key) {
      entry.s3_key = s3Key;
    }

    if (result.page_number !== undefined && result.page_number !== null) {
      entry.pageNumbersSet.add(result.page_number);
    }

    entry.chunks.push({
      chunk_id: result.chunk_id,
      text: result.text || '',
      score: typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : 0,
      page_number: result.page_number,
      section_title: result.section_title,
      clause_number: result.clause_number,
      wasUsedInLLM: llmChunkIdsSet.has(result.chunk_id)
    });

    documentMatchesMap.set(mapKey, entry);
  }

  // ✅ FIX: Merge entries that have the same doc_id but were keyed differently
  const finalMap = new Map<string, typeof documentMatchesMap.values extends () => Iterator<infer T> ? T : never>();

  for (const [key, entry] of documentMatchesMap.entries()) {
    // Use doc_id as the final key if available
    const finalKey = entry.doc_id || key;

    if (finalMap.has(finalKey)) {
      // Merge with existing entry
      const existing = finalMap.get(finalKey)!;
      existing.chunks.push(...entry.chunks);
      entry.pageNumbersSet.forEach(p => existing.pageNumbersSet.add(p));
      if (entry.s3_url && !existing.s3_url) existing.s3_url = entry.s3_url;
      if (entry.s3_key && !existing.s3_key) existing.s3_key = entry.s3_key;
      if (entry.original_file_name && !existing.original_file_name) {
        existing.original_file_name = entry.original_file_name;
      }
      // Merge alternative keys
      entry.alternativeKeys.forEach(k => existing.alternativeKeys.add(k));
    } else {
      finalMap.set(finalKey, entry);
    }
  }

  // Build enhanced document matches
  const enhancedMatches: EnhancedDocumentMatch[] = [];

  for (const [docKey, entry] of finalMap.entries()) {
    if (entry.chunks.length === 0) continue;

    // ✅ FIX: Detect if document is mentioned in response text
    const mentionedInResponse = responseText
      ? isDocumentMentionedInResponse(
        responseText,
        entry.doc_id,
        entry.original_file_name
      )
      : false;

    // ✅ FIX: Verify chunks contain information (if response text provided)
    // For 100% reliability: Check all chunks if document is mentioned, otherwise check used chunks
    let verified = false;
    let verificationResult: VerificationResult | undefined;

    if (responseText) {
      // ✅ FIX: If document is mentioned, verify ALL chunks (not just used ones)
      // This ensures we catch cases where document is mentioned but chunks weren't flagged as used
      const chunksToVerify = mentionedInResponse
        ? entry.chunks  // Verify all chunks if mentioned
        : entry.chunks.filter(c => c.wasUsedInLLM);  // Only verify used chunks if not mentioned

      if (chunksToVerify.length > 0) {
        const chunkTexts = chunksToVerify.map(c => c.text);
        // ✅ FIX: Use higher threshold (0.50) for exact_match verification with dual threshold
        verificationResult = verifyChunksContainInformation(responseText, chunkTexts, {
          minTermMatchRatio: 0.50  // Increased to 50% - much stricter with dual threshold
        });
        verified = verificationResult.verified;

        // ✅ FIX: If verification failed with used chunks but document is mentioned, 
        // try with all chunks (document might be mentioned but chunks not marked as used)
        if (!verified && mentionedInResponse && chunksToVerify.length < entry.chunks.length) {
          const allChunkTexts = entry.chunks.map(c => c.text);
          const allChunksResult = verifyChunksContainInformation(responseText, allChunkTexts, {
            minTermMatchRatio: 0.50
          });
          if (allChunksResult.verified) {
            verificationResult = allChunksResult;
            verified = true;
          }
        }
      }
    }

    // ✅ FIX: Calculate ranking metrics with proof indicators
    const rankingMetrics = calculateDocumentMetrics(
      entry.chunks,
      entry.pageNumbersSet.size > 0 ? Math.max(...Array.from(entry.pageNumbersSet)) : undefined,
      {
        verified,
        mentionedInResponse
      }
    );

    // Group pages into segments
    const pageSegments = groupPagesIntoSegments(entry.chunks);

    // Group by sections if available
    const sectionSegments = entry.chunks.some(c => c.section_title)
      ? groupChunksBySection(entry.chunks)
      : undefined;

    // Build top snippets (prioritize chunks used in LLM)
    const topSnippets: DocumentSnippet[] = [];
    const sortedChunks = [...entry.chunks].sort((a, b) => {
      // Prioritize chunks used in LLM, then by score
      if (a.wasUsedInLLM && !b.wasUsedInLLM) return -1;
      if (!a.wasUsedInLLM && b.wasUsedInLLM) return 1;
      return b.score - a.score;
    });

    for (const chunk of sortedChunks.slice(0, 5)) {
      topSnippets.push({
        chunk_id: chunk.chunk_id,
        text: chunk.text.substring(0, 300),
        score: chunk.score,
        page_number: chunk.page_number,
        section_title: chunk.section_title,
        clause_number: chunk.clause_number
      });
    }

    enhancedMatches.push({
      doc_id: entry.doc_id,
      original_file_name: entry.original_file_name,
      s3_url: entry.s3_url,
      s3_key: entry.s3_key,
      bestScore: rankingMetrics.bestScore,
      totalMatches: entry.chunks.length,
      pageNumbers: Array.from(entry.pageNumbersSet).sort((a, b) => a - b),
      topSnippets,
      relevanceTier: rankingMetrics.relevanceTier,
      compositeScore: rankingMetrics.compositeScore,
      pageSegments,
      sectionSegments,
      verified,
      verificationResult,
      rankingMetrics
    });
  }

  // ✅ FIX: Group by relevanceTier while preserving original order
  // Process documents in order (index 0 to last) and move to appropriate queue
  // No sorting by bestScore within categories - maintain original response order
  const sortedMatches = groupDocumentsByRelevanceTier(enhancedMatches);

  logger.info('📚 Enhanced document matches:', {
    documentCount: sortedMatches.length,
    exactMatches: sortedMatches.filter(d => d.relevanceTier === 'exact_match').length,
    highlyRelevant: sortedMatches.filter(d => d.relevanceTier === 'highly_relevant').length,
    relevant: sortedMatches.filter(d => d.relevanceTier === 'relevant').length,
    lessRelevant: sortedMatches.filter(d => d.relevanceTier === 'less_relevant').length,
    verified: sortedMatches.filter(d => d.verified).length,
    // ✅ FIX: Log proof documents (verified documents are proof documents)
    proofDocuments: sortedMatches.filter(d => d.verified).length,
    topDocument: sortedMatches[0] ? {
      doc_id: sortedMatches[0].doc_id,
      relevanceTier: sortedMatches[0].relevanceTier,
      compositeScore: sortedMatches[0].compositeScore.toFixed(3),
      verified: sortedMatches[0].verified
    } : null,
    // ✅ FIX: Log deduplication stats
    deduplicationStats: {
      uniqueDocIds: new Set(sortedMatches.map(d => d.doc_id).filter(Boolean)).size,
      totalChunks: searchResults.length,
      documentsWithDocId: sortedMatches.filter(d => d.doc_id).length
    }
  });

  return sortedMatches;
}

/**
 * Apply semantic embedding verification as a fallback for chunks that failed basic keyword extraction
 */
export async function applySemanticFallback(
  documentMatches: DocumentMatch[] | EnhancedDocumentMatch[],
  responseText?: string
): Promise<void> {
  if (!responseText) return;

  // Lazy import
  const { calculateSemanticVerification } = await import('../../utils/sourceVerification');

  for (const rawMatch of documentMatches) {
    // Only process enhanced matches that failed keyword verification
    if ('verified' in rawMatch && !rawMatch.verified) {
      const match = rawMatch as EnhancedDocumentMatch;

      // Get the best chunks to test from topSnippets
      const chunksToTest = match.topSnippets.map(s => s.text);

      // Test up to top 2 chunks to save cost
      for (const chunkText of chunksToTest.slice(0, 2)) {
        if (!chunkText) continue;

        const sim = await calculateSemanticVerification(responseText, chunkText);

        // 0.80 is a strong threshold for text embeddings indicating distinct semantic overlap
        if (sim >= 0.80) {
          match.verified = true;
          match.verificationResult = {
            verified: true,
            confidence: sim,
            matchingTerms: [],
            missingTerms: [],
            reason: `Semantic Verification: ${(sim * 100).toFixed(1)}% similarity`,
            semanticSimilarity: sim,
            verificationMethod: 'semantic'
          };
          logger.info(`✅ Semantic verification rescued doc ${match.doc_id} with ${sim.toFixed(2)} similarity`);
          break; // Stop testing other chunks for this doc
        }
      }
    }
  }
}


