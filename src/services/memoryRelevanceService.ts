/**
 * Memory Relevance Service
 * 
 * Provides semantic relevance scoring and filtering for memory documents
 * to optimize context window usage and improve response quality.
 */

import { MemoryContext } from '../types/ragTypes';
import { countTokens } from '../utils/contextWindowManager';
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
 * Scored memory document with relevance score
 */
export interface ScoredMemoryDocument {
  docId: string;
  docName: string;
  summary: string;
  keyFacts: string[];
  retrievedAt: Date;
  queryContext: string;
  metadata?: Record<string, any>;
  relevanceScore: number;
  recencyWeight: number;
  finalScore: number;
}

/**
 * Get relevant memory with semantic scoring and filtering
 * 
 * @param sessionId - Session ID
 * @param query - User query
 * @param maxDocuments - Maximum number of documents to return (default: 20)
 * @param relevanceThreshold - Minimum relevance score (default: 0.3)
 * @param maxTokens - Maximum tokens for memory context (default: 4000)
 * @returns Filtered and scored memory context, or null if no memory
 */
export async function getRelevantMemoryWithScoring(
  sessionId: string,
  query: string,
  maxDocuments: number = 20,
  relevanceThreshold: number = 0.3,
  maxTokens: number = 4000
): Promise<MemoryContext | null> {
  const { getRelevantMemory } = await import('./memoryService');
  
  // Get all memory documents
  const memoryContext = await getRelevantMemory(sessionId, query);
  if (!memoryContext || memoryContext.documents.length === 0) {
    return null;
  }

  logger.info('📊 Scoring memory documents:', {
    sessionId,
    totalDocuments: memoryContext.documents.length,
    maxDocuments,
    relevanceThreshold
  });

  // Score each document
  const scoredDocuments = await Promise.all(
    memoryContext.documents.map(async (doc) => {
      const relevanceScore = await scoreDocumentRelevance(query, doc);
      const recencyWeight = calculateRecencyWeight(doc.retrievedAt);
      const finalScore = relevanceScore * 0.8 + recencyWeight * 0.2; // 80% relevance, 20% recency

      return {
        ...doc,
        relevanceScore,
        recencyWeight,
        finalScore
      } as ScoredMemoryDocument;
    })
  );

  // Sort by final score (descending)
  scoredDocuments.sort((a, b) => b.finalScore - a.finalScore);

  // Filter by threshold and limit
  const filteredDocuments = scoredDocuments
    .filter(doc => doc.finalScore >= relevanceThreshold)
    .slice(0, maxDocuments);

  // Apply token limit
  const selectedDocuments = selectDocumentsWithinTokenLimit(
    filteredDocuments,
    maxTokens
  );

  logger.info('✅ Memory relevance filtering complete:', {
    originalCount: memoryContext.documents.length,
    afterThreshold: filteredDocuments.length,
    afterTokenLimit: selectedDocuments.length,
    avgScore: selectedDocuments.length > 0
      ? selectedDocuments.reduce((sum, d) => sum + d.finalScore, 0) / selectedDocuments.length
      : 0
  });

  if (selectedDocuments.length === 0) {
    return null;
  }

  // Return filtered memory context
  return {
    sessionId: memoryContext.sessionId,
    documents: selectedDocuments.map(doc => ({
      docId: doc.docId,
      docName: doc.docName,
      summary: doc.summary,
      keyFacts: doc.keyFacts,
      retrievedAt: doc.retrievedAt,
      queryContext: doc.queryContext,
      metadata: doc.metadata
    })),
    conversationSummary: memoryContext.conversationSummary,
    lastUpdated: memoryContext.lastUpdated,
    queryHistory: memoryContext.queryHistory
  };
}

/**
 * Score document relevance to query using semantic similarity
 */
async function scoreDocumentRelevance(
  query: string,
  document: {
    summary: string;
    keyFacts: string[];
    queryContext: string;
  }
): Promise<number> {
  try {
    const service = await getAIService();
    
    // Build document text for comparison
    const docText = `${document.summary}\n${document.keyFacts.join(' ')}\n${document.queryContext}`;
    
    // Use embedding similarity for fast scoring
    const [queryEmbedding, docEmbedding] = await Promise.all([
      service.embed(query),
      service.embed(docText.substring(0, 2000)) // Limit doc text for embedding
    ]);

    const queryVector = Array.isArray(queryEmbedding) ? queryEmbedding[0].vector : queryEmbedding.vector;
    const docVector = Array.isArray(docEmbedding) ? docEmbedding[0].vector : docEmbedding.vector;

    // Calculate cosine similarity
    const similarity = cosineSimilarity(queryVector, docVector);
    
    return Math.max(0, Math.min(1, similarity)); // Clamp to [0, 1]
  } catch (error) {
    logger.warn('Failed to score document relevance, using fallback:', error);
    // Fallback: simple keyword matching
    return simpleKeywordScore(query, document);
  }
}

/**
 * Calculate cosine similarity between two vectors
 */
function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) {
    return 0;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  if (denominator === 0) {
    return 0;
  }

  return dotProduct / denominator;
}

/**
 * Simple keyword-based scoring fallback
 */
function simpleKeywordScore(
  query: string,
  document: {
    summary: string;
    keyFacts: string[];
  }
): number {
  const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  const docText = `${document.summary} ${document.keyFacts.join(' ')}`.toLowerCase();
  
  const matches = queryWords.filter(word => docText.includes(word)).length;
  return matches / Math.max(queryWords.length, 1);
}

/**
 * Calculate recency weight (newer documents weighted higher)
 */
function calculateRecencyWeight(retrievedAt: Date): number {
  const now = Date.now();
  const docTime = new Date(retrievedAt).getTime();
  const ageInDays = (now - docTime) / (1000 * 60 * 60 * 24);
  
  // Exponential decay: documents older than 30 days get lower weight
  if (ageInDays <= 7) {
    return 1.0; // Very recent
  } else if (ageInDays <= 30) {
    return 0.8; // Recent
  } else if (ageInDays <= 90) {
    return 0.5; // Older
  } else {
    return 0.2; // Very old
  }
}

/**
 * Select documents within token limit
 */
function selectDocumentsWithinTokenLimit(
  documents: ScoredMemoryDocument[],
  maxTokens: number
): ScoredMemoryDocument[] {
  const selected: ScoredMemoryDocument[] = [];
  let totalTokens = 0;

  for (const doc of documents) {
    // Estimate tokens for this document
    const docText = `${doc.docName}\n${doc.summary}\n${doc.keyFacts.join(', ')}`;
    const docTokens = countTokens(docText);

    if (totalTokens + docTokens <= maxTokens) {
      selected.push(doc);
      totalTokens += docTokens;
    } else {
      // Stop if adding this document would exceed limit
      break;
    }
  }

  return selected;
}

