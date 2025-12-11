import { AppDataSource } from '../Database/config/database';
import { ChatMemory } from '../Database/models/ChatMemory';
import { ChatSession } from '../Database/models/ChatSession';
import { MemoryContext } from '../types/ragTypes';
import logger from '../utils/logger';
import { executeWithDbRetry } from '../utils/dbConnectionHelper';
import { getRelevantMemoryWithScoring } from './memoryRelevanceService';
import * as redisMemoryService from './redisMemoryService';

/**
 * Get or create memory for a chat session
 * Uses Redis as primary, falls back to DB
 */
export async function getOrCreateMemory(sessionId: string): Promise<ChatMemory> {
  // Use Redis memory service if available
  if (redisMemoryService.redisAvailable) {
    return await redisMemoryService.getOrCreateMemory(sessionId);
  }
  
  // Fallback to DB
  return await executeWithDbRetry(async () => {
    const memoryRepo = AppDataSource.getRepository(ChatMemory);
    const sessionRepo = AppDataSource.getRepository(ChatSession);

    let memory = await memoryRepo.findOne({
      where: { sessionId },
      relations: ['session']
    });

    if (!memory) {
      const session = await sessionRepo.findOne({ where: { id: sessionId } });
      if (!session) {
        throw new Error(`Session ${sessionId} not found`);
      }

      memory = memoryRepo.create({
        session,
        sessionId,
        documents: [],
        conversationSummary: '',
        queryHistory: []
      });
      memory = await memoryRepo.save(memory);
      logger.info('Created new chat memory', { sessionId });
    }

    return memory;
  });
}

/**
 * Add document to memory
 * Uses Redis as primary
 */
export async function addDocumentToMemory(
  sessionId: string,
  docId: string,
  docName: string,
  summary: string,
  keyFacts: string[],
  queryContext: string,
  metadata?: Record<string, any>
): Promise<void> {
  // Use Redis memory service if available
  if (redisMemoryService.redisAvailable) {
    return await redisMemoryService.addDocumentToMemory(
      sessionId,
      docId,
      docName,
      summary,
      keyFacts,
      queryContext,
      metadata
    );
  }
  
  // Fallback to DB
  await executeWithDbRetry(async () => {
    const memoryRepo = AppDataSource.getRepository(ChatMemory);
    const memory = await getOrCreateMemory(sessionId);

    const existingDocIndex = memory.documents?.findIndex(doc => doc.docId === docId) ?? -1;

    const documentEntry = {
      docId,
      docName,
      summary,
      keyFacts,
      retrievedAt: new Date(),
      queryContext,
      metadata
    };

    if (existingDocIndex >= 0 && memory.documents) {
      memory.documents[existingDocIndex] = documentEntry;
    } else {
      if (!memory.documents) {
        memory.documents = [];
      }
      memory.documents.push(documentEntry);
    }

    memory.lastUpdated = new Date();
    await memoryRepo.save(memory);
    logger.debug('Added document to memory', { sessionId, docId, docName });
  });
}

/**
 * Get relevant memory for a query
 * Uses relevance scoring if enabled via USE_MEMORY_RELEVANCE_SCORING feature flag
 */
export async function getRelevantMemory(
  sessionId: string,
  query: string
): Promise<MemoryContext | null> {
  // Check if relevance scoring is enabled
  const useRelevanceScoring = process.env.USE_MEMORY_RELEVANCE_SCORING === 'true';
  
  if (useRelevanceScoring) {
    try {
      const maxDocuments = parseInt(process.env.MAX_MEMORY_DOCUMENTS || '20', 10);
      const relevanceThreshold = parseFloat(process.env.MEMORY_RELEVANCE_THRESHOLD || '0.3');
      const maxTokens = 4000; // Reserve tokens for memory context
      
      return await getRelevantMemoryWithScoring(
        sessionId,
        query,
        maxDocuments,
        relevanceThreshold,
        maxTokens
      );
    } catch (error) {
      logger.warn('Memory relevance scoring failed, falling back to basic retrieval:', error);
      // Fall through to basic retrieval
    }
  }

  // Use Redis memory service if available
  if (redisMemoryService.redisAvailable) {
    return await redisMemoryService.getRelevantMemory(sessionId, query);
  }
  
  // Fallback to DB - Basic retrieval (no scoring)
  const memory = await getOrCreateMemory(sessionId);

  if (!memory.documents || memory.documents.length === 0) {
    return null;
  }

  return {
    sessionId: memory.sessionId,
    documents: memory.documents.map(doc => ({
      ...doc,
      retrievedAt: new Date(doc.retrievedAt)
    })),
    conversationSummary: memory.conversationSummary || '',
    lastUpdated: memory.lastUpdated,
    queryHistory: memory.queryHistory?.map(q => ({
      ...q,
      timestamp: new Date(q.timestamp)
    }))
  };
}

/**
 * Update conversation summary
 * Uses Redis as primary
 */
export async function updateConversationSummary(
  sessionId: string,
  summary: string
): Promise<void> {
  // Use Redis memory service if available
  if (redisMemoryService.redisAvailable) {
    return await redisMemoryService.updateConversationSummary(sessionId, summary);
  }
  
  // Fallback to DB
  await executeWithDbRetry(async () => {
    const memoryRepo = AppDataSource.getRepository(ChatMemory);
    const memory = await getOrCreateMemory(sessionId);

    memory.conversationSummary = summary;
    memory.lastUpdated = new Date();
    await memoryRepo.save(memory);
    logger.debug('Updated conversation summary', { sessionId });
  });
}

/**
 * Add query-response pair to history
 * Uses Redis as primary
 */
export async function addToQueryHistory(
  sessionId: string,
  query: string,
  response: string,
  usedRAG: boolean,
  documentIds: string[] = [],
  documentsUsed?: Array<{
    docId: string;
    docName: string;
    chunkIds: string[];
    pageNumbers?: number[];
    scores?: number[];
  }>,
  sources?: Array<{
    doc_id: string;
    original_file_name: string;
    chunk_id: string;
    page_number?: number;
  }>
): Promise<void> {
  // Use Redis memory service if available
  if (redisMemoryService.redisAvailable) {
    return await redisMemoryService.addToQueryHistory(
      sessionId,
      query,
      response,
      usedRAG,
      documentIds,
      documentsUsed,
      sources
    );
  }
  
  // Fallback to DB
  await executeWithDbRetry(async () => {
    const memoryRepo = AppDataSource.getRepository(ChatMemory);
    const memory = await getOrCreateMemory(sessionId);

    if (!memory.queryHistory) {
      memory.queryHistory = [];
    }

    if (memory.queryHistory.length >= 50) {
      memory.queryHistory = memory.queryHistory.slice(-49);
    }

    memory.queryHistory.push({
      query,
      response,
      timestamp: new Date(),
      usedRAG,
      documentIds,
      documentsUsed,
      sources
    });

    memory.lastUpdated = new Date();
    await memoryRepo.save(memory);
    logger.debug('Added to query history', { 
      sessionId, 
      queryLength: query.length,
      hasDocumentsUsed: !!documentsUsed && documentsUsed.length > 0,
      hasSources: !!sources && sources.length > 0
    });
  });
}

/**
 * Get documents from memory by IDs
 * Uses Redis as primary
 */
export async function getDocumentsFromMemory(
  sessionId: string,
  docIds: string[]
): Promise<Array<{
  docId: string;
  docName: string;
  summary: string;
  keyFacts: string[];
  retrievedAt: Date;
  queryContext: string;
  metadata?: Record<string, any>;
}>> {
  // Use Redis memory service if available
  if (redisMemoryService.redisAvailable) {
    return await redisMemoryService.getDocumentsFromMemory(sessionId, docIds);
  }
  
  // Fallback to DB
  const memory = await getOrCreateMemory(sessionId);

  if (!memory.documents) {
    return [];
  }

  return memory.documents.filter(doc => docIds.includes(doc.docId));
}

/**
 * Check if documents exist in memory
 */
export async function hasDocumentsInMemory(
  sessionId: string,
  docIds: string[]
): Promise<boolean> {
  const memory = await getOrCreateMemory(sessionId);

  if (!memory.documents || memory.documents.length === 0) {
    return false;
  }

  return docIds.every(docId => memory.documents!.some(doc => doc.docId === docId));
}

/**
 * Clear memory for a session (useful for testing or reset)
 */
export async function clearMemory(sessionId: string): Promise<void> {
  const memoryRepo = AppDataSource.getRepository(ChatMemory);
  const memory = await memoryRepo.findOne({ where: { sessionId } });

  if (memory) {
    memory.documents = [];
    memory.conversationSummary = '';
    memory.queryHistory = [];
    memory.lastUpdated = new Date();
    await memoryRepo.save(memory);
    logger.info('Cleared memory', { sessionId });
  }
}

