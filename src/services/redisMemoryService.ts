import { RedisClientType } from 'redis';
import { AppDataSource } from '../Database/config/database';
import { ChatMemory } from '../Database/models/ChatMemory';
import { ChatSession } from '../Database/models/ChatSession';
import { MemoryContext } from '../types/ragTypes';
import logger from '../utils/logger';
import { executeWithDbRetry } from '../utils/dbConnectionHelper';
import { verifyRedisPersistence, startPersistenceMonitoring, stopPersistenceMonitoring } from './redisPersistenceService';
import { getSharedRedisClient, isRedisAvailable, executeRedisCommand } from './redisConnectionManager';

// Redis client reference (from shared connection manager)
let redisClient: RedisClientType | null = null;
let _redisAvailable = false;

// Export redisClient for persistence service (backward compatibility)
export { redisClient };

/**
 * Initialize Redis client using shared connection manager
 */
async function initializeRedis(): Promise<void> {
  try {
    // Get shared Redis client
    const client = await getSharedRedisClient();
    if (!client) {
      logger.warn('⚠️ REDIS_URL not configured, Redis memory service will not be available');
      redisAvailable = false;
      redisClient = null;
      return;
    }

    redisClient = client;
    _redisAvailable = isRedisAvailable();
    
    if (_redisAvailable) {
      logger.info('✅ Redis memory service initialized (using shared connection)');
      
      // Verify persistence configuration
      try {
        const persistenceEnabled = await verifyRedisPersistence(redisClient);
        
        if (persistenceEnabled) {
          // Start periodic monitoring (check every hour)
          const checkInterval = parseInt(process.env.REDIS_PERSISTENCE_CHECK_INTERVAL_MINUTES || '60', 10);
          startPersistenceMonitoring(redisClient, checkInterval);
        } else {
          logger.warn('⚠️ Redis persistence is not enabled. Memory data may be lost on Redis restart.');
          logger.warn('⚠️ See REDIS_PERSISTENCE.md for configuration instructions.');
        }
      } catch (persistenceError) {
        logger.warn('⚠️ Could not verify Redis persistence:', persistenceError);
        // Continue anyway - persistence check is not critical for operation
      }
    } else {
      logger.warn('⚠️ Shared Redis connection not available for memory service');
    }
  } catch (error) {
    logger.error('❌ Failed to initialize Redis memory service:', error);
    _redisAvailable = false;
    redisClient = null;
  }
}

/**
 * Get Redis client (with automatic retry)
 */
async function getRedisClient(): Promise<RedisClientType | null> {
  // Refresh client reference in case it changed
  const client = await getSharedRedisClient();
  if (client) {
    redisClient = client;
    redisAvailable = isRedisAvailable();
  }
  return redisClient;
}

/**
 * Get Redis key for session memory
 */
function getMemoryKey(sessionId: string): string {
  return `memory:${sessionId}`;
}

/**
 * Get or create memory for a chat session (from Redis, fallback to DB)
 */
export async function getOrCreateMemory(sessionId: string): Promise<ChatMemory> {
  // Try Redis first
  const redisClientForMemory = await getRedisClient();
  if (redisClientForMemory && isRedisAvailable()) {
    try {
      const memoryKey = getMemoryKey(sessionId);
      const cached = await executeRedisCommand(
        (c) => c.get(memoryKey),
        null
      );
      
      if (cached) {
        const memoryData = JSON.parse(cached);
        // Convert to ChatMemory entity (we'll need to reconstruct it)
        // Convert documents: retrievedAt from string to Date
        const documents = (memoryData.documents || []).map((doc: any) => ({
          ...doc,
          retrievedAt: doc.retrievedAt instanceof Date 
            ? doc.retrievedAt 
            : new Date(doc.retrievedAt || Date.now())
        }));
        
        // Convert queryHistory: timestamp from string to Date
        const queryHistory = (memoryData.queryHistory || []).map((q: any) => ({
          ...q,
          timestamp: q.timestamp instanceof Date 
            ? q.timestamp 
            : new Date(q.timestamp || Date.now())
        }));
        
        // Check if DB record exists, create if not
        return await executeWithDbRetry(async () => {
          const memoryRepo = AppDataSource.getRepository(ChatMemory);
          const sessionRepo = AppDataSource.getRepository(ChatSession);
          
          const session = await sessionRepo.findOne({ where: { id: sessionId } });
          if (!session) {
            throw new Error(`Session ${sessionId} not found`);
          }
          
          let memory: ChatMemory | null = await memoryRepo.findOne({ where: { sessionId } });
          if (!memory) {
            memory = memoryRepo.create({
              session,
              sessionId,
              documents,
              conversationSummary: memoryData.conversationSummary || '',
              queryHistory
            });
            memory = await memoryRepo.save(memory);
          } else {
            // Update from Redis (Redis is source of truth during active session)
            memory.documents = documents;
            memory.conversationSummary = memoryData.conversationSummary || '';
            memory.queryHistory = queryHistory;
            memory.lastUpdated = new Date(memoryData.lastUpdated || Date.now());
          }
          return memory;
        });
      }
      // If cached was null/empty, fall through to DB
    } catch (error) {
      logger.warn('⚠️ Failed to get memory from Redis, falling back to DB:', error);
    }
  }
  // Redis not available or cache miss - fall through to DB
  
  // Fallback to DB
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
  
  // Hydrate Redis if available
  const redisClientForHydration = await getRedisClient();
  if (redisClientForHydration && isRedisAvailable()) {
    await hydrateMemoryToRedis(sessionId, memory);
  }
  
  return memory;
}

/**
 * Check if we should skip Redis operations due to critical memory
 */
async function shouldSkipRedisOperations(): Promise<boolean> {
  try {
    const { getRedisMemoryInfo } = await import('./redisMemoryMonitor');
    const memoryInfo = await getRedisMemoryInfo();
    
    if (memoryInfo && (memoryInfo.status === 'critical' || memoryInfo.usagePercentRss >= 90)) {
      return true; // Skip Redis operations if memory is critical
    }
    return false;
  } catch (error) {
    return false; // If we can't check, proceed (might fail but that's handled)
  }
}

/**
 * Hydrate memory from DB to Redis (called when session is opened)
 */
export async function hydrateMemoryToRedis(sessionId: string, memory?: ChatMemory): Promise<void> {
  const redisClientForHydration = await getRedisClient();
  if (!redisClientForHydration || !isRedisAvailable()) {
    return;
  }
  
  // Check if memory is critical before attempting operation
  if (await shouldSkipRedisOperations()) {
    logger.debug('⚠️ Skipping Redis hydration - memory is critical, will use DB only', { sessionId });
    return;
  }
  
  try {
    if (!memory) {
      const memoryRepo = AppDataSource.getRepository(ChatMemory);
      const foundMemory = await memoryRepo.findOne({ where: { sessionId } });
      if (!foundMemory) {
        return; // No memory to hydrate
      }
      memory = foundMemory;
    }
    
    const memoryKey = getMemoryKey(sessionId);
    const memoryData = {
      documents: memory.documents || [],
      conversationSummary: memory.conversationSummary || '',
      queryHistory: memory.queryHistory || [],
      lastUpdated: memory.lastUpdated.toISOString()
    };
    
    // Store in Redis with no expiration (will be managed by cron job)
    const result = await executeRedisCommand(
      (c) => c.set(memoryKey, JSON.stringify(memoryData)),
      undefined
    );
    
    // ✅ FIX: Check if operation actually succeeded before logging success
    if (result === undefined) {
      logger.debug('⚠️ Failed to hydrate memory to Redis (OOM or error), will use DB fallback', { sessionId });
      return; // Don't log success if it failed
    }
    
    logger.debug('💾 Hydrated memory to Redis', { sessionId });
  } catch (error) {
    logger.warn('⚠️ Failed to hydrate memory to Redis:', error);
  }
}

/**
 * Update memory in Redis (primary storage)
 */
export async function updateMemoryInRedis(sessionId: string, updates: {
  documents?: ChatMemory['documents'];
  conversationSummary?: string;
  queryHistory?: ChatMemory['queryHistory'];
}): Promise<void> {
  const redisClientForUpdate = await getRedisClient();
  if (!redisClientForUpdate || !isRedisAvailable()) {
    // Fallback to DB if Redis not available
    await executeWithDbRetry(async () => {
      const memoryRepo = AppDataSource.getRepository(ChatMemory);
      const memory = await getOrCreateMemory(sessionId);
      
      if (updates.documents !== undefined) {
        memory.documents = updates.documents;
      }
      if (updates.conversationSummary !== undefined) {
        memory.conversationSummary = updates.conversationSummary;
      }
      if (updates.queryHistory !== undefined) {
        memory.queryHistory = updates.queryHistory;
      }
      memory.lastUpdated = new Date();
      await memoryRepo.save(memory);
    });
    return;
  }
  
  // Check if memory is critical before attempting operation
  if (await shouldSkipRedisOperations()) {
    logger.debug('⚠️ Skipping Redis update - memory is critical, falling back to DB', { sessionId });
    // Fallback to DB
    await executeWithDbRetry(async () => {
      const memoryRepo = AppDataSource.getRepository(ChatMemory);
      const memory = await getOrCreateMemory(sessionId);
      
      if (updates.documents !== undefined) {
        memory.documents = updates.documents;
      }
      if (updates.conversationSummary !== undefined) {
        memory.conversationSummary = updates.conversationSummary;
      }
      if (updates.queryHistory !== undefined) {
        memory.queryHistory = updates.queryHistory;
      }
      memory.lastUpdated = new Date();
      await memoryRepo.save(memory);
    });
    return;
  }
  
  try {
    const memoryKey = getMemoryKey(sessionId);
    const existing = await executeRedisCommand(
      (c) => c.get(memoryKey),
      null
    );
    
    let memoryData: any;
    if (existing) {
      memoryData = JSON.parse(existing);
    } else {
      // Get from DB if not in Redis
      const memory = await executeWithDbRetry(async () => {
        return await getOrCreateMemory(sessionId);
      });
      memoryData = {
        documents: (memory.documents || []).map(doc => ({
          ...doc,
          retrievedAt: doc.retrievedAt instanceof Date 
            ? doc.retrievedAt.toISOString() 
            : (typeof doc.retrievedAt === 'string' ? doc.retrievedAt : new Date().toISOString())
        })),
        conversationSummary: memory.conversationSummary || '',
        queryHistory: (memory.queryHistory || []).map(q => ({
          ...q,
          timestamp: q.timestamp instanceof Date 
            ? q.timestamp.toISOString() 
            : (typeof q.timestamp === 'string' ? q.timestamp : new Date().toISOString())
        })),
        lastUpdated: memory.lastUpdated.toISOString()
      };
    }
    
    // Apply updates
    if (updates.documents !== undefined) {
      // Convert Date objects to ISO strings for Redis storage
      memoryData.documents = updates.documents.map(doc => ({
        ...doc,
        retrievedAt: doc.retrievedAt instanceof Date 
          ? doc.retrievedAt.toISOString() 
          : (typeof doc.retrievedAt === 'string' ? doc.retrievedAt : new Date().toISOString())
      }));
    }
    if (updates.conversationSummary !== undefined) {
      memoryData.conversationSummary = updates.conversationSummary;
    }
    if (updates.queryHistory !== undefined) {
      // Convert Date objects to ISO strings for Redis storage
      memoryData.queryHistory = updates.queryHistory.map(q => ({
        ...q,
        timestamp: q.timestamp instanceof Date 
          ? q.timestamp.toISOString() 
          : (typeof q.timestamp === 'string' ? q.timestamp : new Date().toISOString())
      }));
    }
    memoryData.lastUpdated = new Date().toISOString();
    
    // Save to Redis
    const redisResult = await executeRedisCommand(
      (c) => c.set(memoryKey, JSON.stringify(memoryData)),
      undefined
    );
    
    // Check if Redis save succeeded
    // If executeRedisCommand returns undefined, Redis operation failed (OOM or other error)
    if (redisResult === undefined) {
      // Redis save failed - fallback to DB
      logger.warn('⚠️ Redis save failed (OOM or error), falling back to database', { sessionId });
      await executeWithDbRetry(async () => {
        const memoryRepo = AppDataSource.getRepository(ChatMemory);
        const memory = await getOrCreateMemory(sessionId);
        
        if (updates.documents !== undefined) {
          memory.documents = updates.documents;
        }
        if (updates.conversationSummary !== undefined) {
          memory.conversationSummary = updates.conversationSummary;
        }
        if (updates.queryHistory !== undefined) {
          memory.queryHistory = updates.queryHistory;
        }
        memory.lastUpdated = new Date();
        await memoryRepo.save(memory);
        logger.info('✅ Fallback: Saved memory to database', { sessionId });
      });
      return; // Don't log success if Redis failed
    }
    
    logger.debug('💾 Updated memory in Redis', { sessionId });
  } catch (error) {
    logger.error('❌ Failed to update memory in Redis:', error);
    // Fallback to DB on exception
    try {
      await executeWithDbRetry(async () => {
        const memoryRepo = AppDataSource.getRepository(ChatMemory);
        const memory = await getOrCreateMemory(sessionId);
        
        if (updates.documents !== undefined) {
          memory.documents = updates.documents;
        }
        if (updates.conversationSummary !== undefined) {
          memory.conversationSummary = updates.conversationSummary;
        }
        if (updates.queryHistory !== undefined) {
          memory.queryHistory = updates.queryHistory;
        }
        memory.lastUpdated = new Date();
        await memoryRepo.save(memory);
        logger.info('✅ Fallback: Saved memory to database after exception', { sessionId });
      });
    } catch (dbError) {
      logger.error('❌ Failed to fallback to DB after Redis error:', dbError);
      // Don't throw - allow operation to fail gracefully
    }
  }
}

/**
 * Add document to memory (Redis)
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
  const memory = await getOrCreateMemory(sessionId);
  
  const documentEntry = {
    docId,
    docName,
    summary,
    keyFacts,
    retrievedAt: new Date(), // Store as Date object, not ISO string
    queryContext,
    metadata
  };
  
  const documents = memory.documents || [];
  const existingDocIndex = documents.findIndex(doc => doc.docId === docId);
  
  if (existingDocIndex >= 0) {
    documents[existingDocIndex] = documentEntry;
  } else {
    documents.push(documentEntry);
  }
  
  // Update in Redis
  await updateMemoryInRedis(sessionId, { documents });
  logger.debug('Added document to memory', { sessionId, docId, docName });
}

/**
 * Get relevant memory for a query (from Redis)
 */
export async function getRelevantMemory(
  sessionId: string,
  query: string
): Promise<MemoryContext | null> {
  const memory = await getOrCreateMemory(sessionId);
  
  if (!memory.documents || memory.documents.length === 0) {
    return null;
  }
  
  return {
    sessionId: memory.sessionId,
    documents: memory.documents.map(doc => ({
      ...doc,
      retrievedAt: doc.retrievedAt instanceof Date 
        ? doc.retrievedAt 
        : new Date(doc.retrievedAt)
    })),
    conversationSummary: memory.conversationSummary || '',
    lastUpdated: memory.lastUpdated,
    queryHistory: memory.queryHistory?.map(q => ({
      ...q,
      timestamp: q.timestamp instanceof Date 
        ? q.timestamp 
        : new Date(q.timestamp)
    }))
  };
}

/**
 * Update conversation summary (Redis)
 */
export async function updateConversationSummary(
  sessionId: string,
  summary: string
): Promise<void> {
  await updateMemoryInRedis(sessionId, { conversationSummary: summary });
  logger.debug('Updated conversation summary', { sessionId });
}

/**
 * Add to query history (Redis)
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
  const memory = await getOrCreateMemory(sessionId);
  const queryHistory = memory.queryHistory || [];
  
  // Keep only last 50 queries
  const updatedHistory = queryHistory.length >= 50 
    ? [...queryHistory.slice(-49), {
        query,
        response,
        timestamp: new Date(),
        usedRAG,
        documentIds,
        documentsUsed,
        sources
      }]
    : [...queryHistory, {
        query,
        response,
        timestamp: new Date(),
        usedRAG,
        documentIds,
        documentsUsed,
        sources
      }];
  
  await updateMemoryInRedis(sessionId, { queryHistory: updatedHistory });
  logger.debug('Added to query history', { sessionId });
}

/**
 * Get documents from memory by IDs (Redis)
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
  const memory = await getOrCreateMemory(sessionId);
  
  if (!memory.documents) {
    return [];
  }
  
  return memory.documents
    .filter(doc => docIds.includes(doc.docId))
    .map(doc => ({
      ...doc,
      retrievedAt: doc.retrievedAt instanceof Date 
        ? doc.retrievedAt 
        : new Date(doc.retrievedAt)
    }));
}

/**
 * Flush memory from Redis to DB (called by cron job)
 */
export async function flushMemoryToDB(sessionId: string): Promise<boolean> {
  const redisClientForFlush = await getRedisClient();
  if (!redisClientForFlush || !isRedisAvailable()) {
    return false;
  }
  
  try {
    const memoryKey = getMemoryKey(sessionId);
    const cached = await executeRedisCommand(
      (c) => c.get(memoryKey),
      null
    );
    
    if (!cached) {
      return false; // Nothing to flush
    }
    
    const memoryData = JSON.parse(cached);
    const flushedLastUpdated = new Date(memoryData.lastUpdated || Date.now());
    
    await executeWithDbRetry(async () => {
      const memoryRepo = AppDataSource.getRepository(ChatMemory);
      const sessionRepo = AppDataSource.getRepository(ChatSession);
      
      const session = await sessionRepo.findOne({ where: { id: sessionId } });
      if (!session) {
        logger.warn('⚠️ Session not found for memory flush:', { sessionId });
        throw new Error(`Session ${sessionId} not found`);
      }
      
      let memory = await memoryRepo.findOne({ where: { sessionId } });
      if (!memory) {
        memory = memoryRepo.create({
          session,
          sessionId,
          documents: memoryData.documents || [],
          conversationSummary: memoryData.conversationSummary || '',
          queryHistory: memoryData.queryHistory || []
        });
      } else {
        memory.documents = memoryData.documents || [];
        memory.conversationSummary = memoryData.conversationSummary || '';
        memory.queryHistory = memoryData.queryHistory || [];
      }
      
      memory.lastUpdated = flushedLastUpdated;
      await memoryRepo.save(memory);
    });
    
    // Re-read and only delete if unchanged (CAS by lastUpdated)
    const current = await executeRedisCommand(
      (c) => c.get(memoryKey),
      null
    );
    if (!current) {
      return true;
    }
    try {
      const currentData = JSON.parse(current);
      const currentLastUpdated = currentData?.lastUpdated ? new Date(currentData.lastUpdated) : undefined;
      const isUnchanged = currentLastUpdated && currentLastUpdated.getTime() === flushedLastUpdated.getTime();
      if (isUnchanged) {
        await executeRedisCommand(
          (c) => c.del(memoryKey),
          undefined
        );
      } else {
        logger.warn('⚠️ Memory updated after flush; leaving Redis data intact for next flush', {
          sessionId,
          flushedLastUpdated: flushedLastUpdated.toISOString(),
          currentLastUpdated: currentData?.lastUpdated
        });
      }
    } catch (err) {
      // If parsing fails, avoid deleting to prevent data loss
      logger.warn('⚠️ Failed to parse Redis memory during CAS delete; keeping Redis entry', {
        sessionId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    
    logger.debug('💾 Flushed memory to DB', { sessionId });
    return true;
  } catch (error) {
    logger.error('❌ Failed to flush memory to DB:', { sessionId, error });
    return false;
  }
}

/**
 * Get all session IDs with memory in Redis
 */
export async function getAllMemorySessionIds(): Promise<string[]> {
  const redisClientForKeys = await getRedisClient();
  if (!redisClientForKeys || !isRedisAvailable()) {
    return [];
  }
  
  try {
    const keys = await executeRedisCommand(
      (c) => c.keys('memory:*'),
      []
    ) || [];
    return keys.map((key: string) => key.replace('memory:', ''));
  } catch (error) {
    logger.error('❌ Failed to get memory session IDs:', error);
    return [];
  }
}

/**
 * Close Redis connection
 * Note: Uses shared connection, so we only flush data, not close connection
 */
export async function closeRedisMemory(): Promise<void> {
  // Stop persistence monitoring
  try {
    stopPersistenceMonitoring();
  } catch (error) {
    // Ignore errors when stopping monitoring
  }

  // Best-effort flush of all in-memory sessions to DB before shutdown
  // Note: We don't close the shared connection here - it's managed by connection manager
  try {
    const sessionIds = await getAllMemorySessionIds();
    if (sessionIds.length > 0) {
      logger.info('🔄 Flushing memory to DB before shutdown', { sessions: sessionIds.length });
      for (const sessionId of sessionIds) {
        try {
          await flushMemoryToDB(sessionId);
        } catch (error) {
          logger.warn('⚠️ Failed to flush memory during shutdown (will leave Redis data intact)', {
            sessionId,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
    }
  } catch (error) {
    logger.warn('⚠️ Failed to enumerate sessions during shutdown; skipping flush', error);
  }

  // Clear local references (shared connection remains open)
  redisClient = null;
  _redisAvailable = false;
  logger.info('✅ Redis memory service closed (shared connection remains active)');
}

// Initialize on import (will use shared connection manager)
initializeRedis().catch(err => {
  logger.error('❌ Failed to initialize Redis memory service:', err);
});

// Export redisAvailable - dynamically checks shared connection status
// Update status function
function updateRedisAvailableStatus(): boolean {
  _redisAvailable = isRedisAvailable();
  return _redisAvailable;
}

// Update status periodically and on initialization
setInterval(updateRedisAvailableStatus, 2000); // Update every 2 seconds
updateRedisAvailableStatus(); // Initial update

// Export as boolean property (backward compatible)
// This is a live value that gets updated periodically
export let redisAvailable = _redisAvailable;

// Update the exported value periodically (sync with internal state)
setInterval(() => {
  _redisAvailable = updateRedisAvailableStatus();
  redisAvailable = _redisAvailable;
}, 2000);

