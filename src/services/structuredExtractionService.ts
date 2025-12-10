/**
 * Structured Extraction Service
 * 
 * Extracts structured entities (POs, invoices, contracts) from document chunks
 * with specific fields (PO numbers, dates, quantities, etc.)
 */

import { SearchResult } from './searchService';
import { isExhaustiveQuery } from '../utils/querySpecUtils';
import { STRUCTURED_EXTRACTION_LIMITS } from '../config/retrievalConfig';
import logger from '../utils/logger';
import { countTokens } from '../utils/contextWindowManager';

// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    aiService = (await import('./aiService')).default;
  }
  return aiService;
}

/**
 * Extract structured entities from chunks
 */
export interface StructuredEntity {
  identifier: string; // PO number, invoice number, etc.
  entityType: string; // purchase_order, invoice, contract, etc.
  fields: Record<string, any>; // deliveryDate, quantity, specification, etc.
  sourceChunkId: string;
  sourceDocId: string;
  confidence: number;
}

export interface StructuredExtractionResult {
  entities: StructuredEntity[];
  totalCount: number;
  confidence: number;
  metadata: {
    entityType: string;
    extractionMethod: string;
    fieldsExtracted: string[];
  };
}

/**
 * Extract entities from chunks based on entity type and fields
 * PRODUCTION-GRADE: Handles large chunk sets with token budget management and batching
 */
export async function extractStructuredEntities(
  chunks: SearchResult[],
  entityType: string,
  extractionFields: string[],
  query?: string
): Promise<StructuredExtractionResult> {
  logger.info('🔄 Starting structured entity extraction:', {
    entityType,
    fields: extractionFields,
    chunks: chunks.length
  });

  // CRITICAL: Token budget management for large chunk sets
  // Claude models have 200K token limit, reserve 30K for prompt/response/safety (more conservative)
  const MAX_TOKENS_PER_REQUEST = 170000; // More conservative limit
  
  // Calculate actual token count (more accurate than char estimation)
  const basePrompt = buildExtractionPrompt(entityType, extractionFields, buildExtractionSchema(entityType, extractionFields), '', query);
  const basePromptTokens = countTokens(basePrompt);
  // Reserve tokens for: base prompt + chunk separators + response + safety margin
  const SEPARATOR_OVERHEAD = 20; // Tokens per chunk separator (\n\n---\n\n)
  const RESPONSE_RESERVE = 5000; // Reserve for response
  const SAFETY_MARGIN = 10000; // Extra safety margin
  const availableTokensForChunks = MAX_TOKENS_PER_REQUEST - basePromptTokens - RESPONSE_RESERVE - SAFETY_MARGIN;
  
  // Estimate tokens for chunks (use actual token counting if available)
  let totalChunkTokens = 0;
  for (const chunk of chunks) {
    // Use original text from metadata if available (from compression)
    const textToUse = chunk.metadata?.originalText || chunk.text || '';
    const chunkText = `[Chunk - Document: ${chunk.original_file_name || chunk.doc_id}]\n${textToUse}`;
    totalChunkTokens += countTokens(chunkText);
  }
  
  const needsBatching = totalChunkTokens > availableTokensForChunks;

  if (needsBatching) {
    logger.warn('⚠️ Large chunk set detected, processing in batches:', {
      totalChunks: chunks.length,
      totalChunkTokens,
      availableTokensForChunks,
      estimatedBatches: Math.ceil(totalChunkTokens / availableTokensForChunks)
    });
    return await extractStructuredEntitiesBatched(
      chunks,
      entityType,
      extractionFields,
      query,
      availableTokensForChunks
    );
  }

  // Single batch processing (original logic for smaller sets)
  try {
    const service = await getAIService();
    
    // Build extraction schema based on entity type and fields
    const schema = buildExtractionSchema(entityType, extractionFields);
    
    // Combine chunk texts
    // ✅ CRITICAL: Use original text from metadata if available (from compression)
    // This ensures structured extraction uses full text, not snippets
    const chunksText = chunks.map((c, i) => {
      const textToUse = c.metadata?.originalText || c.text || '';
      return `[Chunk ${i + 1} - Document: ${c.original_file_name || c.doc_id}]\n${textToUse}`;
    }).join('\n\n---\n\n');

    const prompt = buildExtractionPrompt(entityType, extractionFields, schema, chunksText, query);

    // Retry logic with exponential backoff for transient errors
    const MAX_RETRIES = 3;
    let lastError: any = null;
    
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        const response = await service.chat([
          { role: 'user', content: prompt }
        ], {
          maxTokens: 4000,
          temperature: 0.1 // Low temperature for deterministic extraction
        });
        
        // Success - process response
        const jsonMatch = response.text.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          const extractedData = JSON.parse(jsonMatch[0]);
          if (Array.isArray(extractedData)) {
            // Map extracted data to StructuredEntity format
            const entities = mapToStructuredEntities(
              extractedData,
              chunks,
              entityType,
              extractionFields
            );

            logger.info('✅ Structured extraction complete:', {
              entityType,
              entitiesFound: entities.length,
              fieldsExtracted: extractionFields
            });

            return {
              entities,
              totalCount: entities.length,
              confidence: entities.length > 0 ? 0.9 : 0.3,
              metadata: {
                entityType,
                extractionMethod: 'llm',
                fieldsExtracted: extractionFields
              }
            };
          }
        }

        // Fallback: regex-based extraction if parsing failed
        logger.warn('⚠️ LLM extraction parsing failed, falling back to regex');
        return extractWithRegex(chunks, entityType, extractionFields);
        
      } catch (error: any) {
        lastError = error;
        
        // Check if it's a retryable error (500, 429, network errors)
        const isRetryable = 
          error?.status === 500 || 
          error?.status === 429 ||
          error?.error?.type === 'server_error' ||
          error?.message?.includes('timeout') ||
          error?.message?.includes('network') ||
          error?.code === 'ECONNRESET' ||
          error?.code === 'ETIMEDOUT';
        
        if (!isRetryable || attempt === MAX_RETRIES - 1) {
          // Not retryable or last attempt - check for token limit
          if (error?.message?.includes('too long') || error?.message?.includes('token') || error?.error?.message?.includes('too long')) {
            logger.error('❌ Token limit exceeded, falling back to batched processing:', error);
            // Retry with batching
            const MAX_TOKENS_PER_REQUEST = 180000;
            const basePrompt = buildExtractionPrompt(entityType, extractionFields, buildExtractionSchema(entityType, extractionFields), '', query);
            const basePromptTokens = countTokens(basePrompt);
            const availableTokensForChunks = MAX_TOKENS_PER_REQUEST - basePromptTokens - 2000;
            return await extractStructuredEntitiesBatched(
              chunks,
              entityType,
              extractionFields,
              query,
              availableTokensForChunks
            );
          }
          // Not retryable - break and fall through to regex fallback
          break;
        }
        
        // Calculate exponential backoff delay: 1s, 2s, 4s
        const delayMs = Math.pow(2, attempt) * 1000;
        logger.warn(`⚠️ Retryable error on attempt ${attempt + 1}/${MAX_RETRIES}, retrying in ${delayMs}ms:`, {
          error: error?.message || error?.error?.message,
          status: error?.status
        });
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    // If we get here, all retries failed - fallback to regex
    logger.error('❌ Structured extraction failed after retries:', lastError);
    return extractWithRegex(chunks, entityType, extractionFields);
  } catch (error: any) {
    // Outer catch for unexpected errors
    logger.error('❌ Unexpected error in structured extraction:', error);
    return extractWithRegex(chunks, entityType, extractionFields);
  }
}

/**
 * Extract entities from chunks in batches (for large chunk sets)
 * PRODUCTION-GRADE: Intelligent batching with token budget management
 */
async function extractStructuredEntitiesBatched(
  chunks: SearchResult[],
  entityType: string,
  extractionFields: string[],
  query: string | undefined,
  maxTokensPerBatch: number
): Promise<StructuredExtractionResult> {
  logger.info('📦 Processing chunks in batches:', {
    totalChunks: chunks.length,
    maxTokensPerBatch
  });

  const service = await getAIService();
  const schema = buildExtractionSchema(entityType, extractionFields);
  const basePrompt = buildExtractionPrompt(entityType, extractionFields, schema, '', query);
  const basePromptTokens = countTokens(basePrompt);
  
  // CRITICAL: Much more conservative token calculation
  // We need to account for: base prompt + chunks + separators + response + safety
  const SEPARATOR_OVERHEAD = 20; // Tokens per chunk separator (\n\n---\n\n)
  const RESPONSE_RESERVE = 5000;
  const SAFETY_MARGIN = 20000; // Increased safety margin
  // Maximum tokens for chunks only (base prompt already accounted for)
  // Use a much smaller limit to ensure we never exceed 200K total
  const MAX_CHUNK_TOKENS_PER_BATCH = 80000; // Hard cap at 80K for chunks (very conservative)
  const availableTokensForChunks = Math.min(
    maxTokensPerBatch - basePromptTokens - RESPONSE_RESERVE - SAFETY_MARGIN,
    MAX_CHUNK_TOKENS_PER_BATCH
  );
  
  logger.info('🔢 Token budget calculation:', {
    maxTokensPerBatch,
    basePromptTokens,
    availableTokensForChunks,
    maxChunkTokensPerBatch: MAX_CHUNK_TOKENS_PER_BATCH
  });
  
  // Sort chunks by relevance (if they have scores, prioritize higher scores)
  const sortedChunks = [...chunks].sort((a, b) => (b.score || 0) - (a.score || 0));
  
  // Create batches that fit within token budget (with proper accounting)
  const batches: SearchResult[][] = [];
  let currentBatch: SearchResult[] = [];
  let currentBatchTokens = 0;

  for (const chunk of sortedChunks) {
    // Calculate chunk tokens including formatting
    // Use original text from metadata if available (from compression)
    const textToUse = chunk.metadata?.originalText || chunk.text || '';
    const chunkHeader = `[Chunk ${currentBatch.length + 1} - Document: ${chunk.original_file_name || chunk.doc_id}]\n`;
    const chunkText = chunkHeader + textToUse;
    const chunkTokens = countTokens(chunkText);
    const separatorTokens = currentBatch.length > 0 ? SEPARATOR_OVERHEAD : 0; // Add separator if not first chunk
    const totalChunkTokens = chunkTokens + separatorTokens;
    
    // Check if adding this chunk would exceed limit
    if (currentBatchTokens + totalChunkTokens > availableTokensForChunks && currentBatch.length > 0) {
      // Start new batch
      batches.push(currentBatch);
      currentBatch = [chunk];
      currentBatchTokens = chunkTokens; // No separator for first chunk
    } else {
      currentBatch.push(chunk);
      currentBatchTokens += totalChunkTokens;
    }
  }
  
  // Add last batch
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  logger.info('📊 Batch distribution:', {
    totalBatches: batches.length,
    batches: batches.map((b, i) => {
      const batchTokens = b.reduce((sum, c) => {
        // Use original text from metadata if available (from compression)
        const textToUse = c.metadata?.originalText || c.text || '';
        const chunkText = `[Chunk - Document: ${c.original_file_name || c.doc_id}]\n${textToUse}`;
        return sum + countTokens(chunkText);
      }, 0);
      return {
        batch: i + 1,
        chunks: b.length,
        tokens: batchTokens,
        withinLimit: batchTokens <= availableTokensForChunks
      };
    })
  });

  // Process batches in parallel with concurrency limit to optimize performance
  // Claude rate limit: 30,000 input tokens/minute
  // Process 2-3 batches in parallel to speed up while respecting rate limits
  const CONCURRENCY_LIMIT = batches.length > 1 ? Math.min(3, batches.length) : 1; // Process up to 3 batches in parallel
  const allEntities: StructuredEntity[] = [];
  const seenIdentifiers = new Set<string>();

  // Process batches with controlled concurrency
  const processBatch = async (batch: SearchResult[], batchIndex: number): Promise<StructuredEntity[]> => {
    let retries = 3;
    
    while (retries > 0) {
      try {
        const chunksText = batch.map((c, idx) => 
          `[Chunk ${idx + 1} - Document: ${c.original_file_name || c.doc_id}]\n${c.text || ''}`
        ).join('\n\n---\n\n');

        const prompt = buildExtractionPrompt(entityType, extractionFields, schema, chunksText, query);
        
        // CRITICAL: Verify prompt size before sending
        const promptTokens = countTokens(prompt);
        const MAX_TOKENS = 170000; // Same limit as main function
        if (promptTokens > MAX_TOKENS) {
          throw new Error(`Batch ${batchIndex + 1} prompt too large: ${promptTokens} tokens > ${MAX_TOKENS} limit. Batch has ${batch.length} chunks.`);
        }

        logger.info(`📤 Sending batch ${batchIndex + 1}/${batches.length}:`, {
          chunks: batch.length,
          promptTokens,
          withinLimit: promptTokens <= MAX_TOKENS
        });

        const response = await service.chat([
          { role: 'user', content: prompt }
        ], {
          maxTokens: 3000, // Reduced from 4000 for faster processing
          temperature: 0.1
        });

        // Parse JSON response
        const jsonMatch = response.text.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          const extractedData = JSON.parse(jsonMatch[0]);
          if (Array.isArray(extractedData)) {
            const entities = mapToStructuredEntities(extractedData, batch, entityType, extractionFields);
            logger.info(`✅ Batch ${batchIndex + 1}/${batches.length} successful:`, {
              entitiesFound: entities.length
            });
            return entities; // Return entities for this batch
          }
        }
        // If parsing failed, fall back to regex
        const regexEntities = extractWithRegex(batch, entityType, extractionFields).entities;
        return regexEntities;
      } catch (error: any) {
        // Handle rate limit errors with exponential backoff
        if (error?.error?.type === 'rate_limit_error' || error?.message?.includes('rate limit')) {
          const backoffMs = Math.pow(2, 3 - retries) * 2000;
          logger.warn(`⚠️ Rate limit hit for batch ${batchIndex + 1}, retrying in ${backoffMs}ms (${retries} retries left)...`);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          retries--;
          continue;
        }
        
        // Handle token limit errors - fall back to regex
        if (error?.error?.message?.includes('too long') || error?.message?.includes('too long')) {
          logger.error(`❌ Batch ${batchIndex + 1} still too large after batching. Using regex fallback.`, {
            batchSize: batch.length,
            error: error?.message || error
          });
          return extractWithRegex(batch, entityType, extractionFields).entities;
        }
        
        // For other errors, retry with backoff
        if (retries > 0) {
          const backoffMs = Math.pow(2, 3 - retries) * 1000;
          logger.warn(`⚠️ Batch ${batchIndex + 1} extraction failed, retrying in ${backoffMs}ms (${retries} retries left):`, error?.message || error);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          retries--;
          continue;
        }
        
        // All retries exhausted, fall back to regex
        logger.warn(`⚠️ Batch ${batchIndex + 1} extraction failed after all retries, using regex fallback:`, error?.message || error);
        return extractWithRegex(batch, entityType, extractionFields).entities;
      }
    }
    
    // Fallback to regex if all retries exhausted
    return extractWithRegex(batch, entityType, extractionFields).entities;
  };

  // Process batches with concurrency control
  const processBatchesWithConcurrency = async () => {
    for (let i = 0; i < batches.length; i += CONCURRENCY_LIMIT) {
      const batchGroup = batches.slice(i, i + CONCURRENCY_LIMIT);
      const batchPromises = batchGroup.map((batch, groupIndex) => 
        processBatch(batch, i + groupIndex)
      );
      
      const results = await Promise.allSettled(batchPromises);
      
      // Merge results from this group
      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        const batchIndex = i + j;
        
        if (result.status === 'fulfilled') {
          const entities = result.value;
          for (const entity of entities) {
            if (!seenIdentifiers.has(entity.identifier)) {
              seenIdentifiers.add(entity.identifier);
              allEntities.push(entity);
            }
          }
          logger.info(`✅ Processed batch ${batchIndex + 1}/${batches.length}:`, {
            entitiesFound: entities.length,
            totalEntities: allEntities.length
          });
        } else {
          logger.error(`❌ Batch ${batchIndex + 1} processing failed:`, result.reason);
          // Fallback to regex for failed batch
          const regexEntities = extractWithRegex(batches[batchIndex], entityType, extractionFields).entities;
          for (const entity of regexEntities) {
            if (!seenIdentifiers.has(entity.identifier)) {
              seenIdentifiers.add(entity.identifier);
              allEntities.push(entity);
            }
          }
        }
      }
      
      // Small delay between batch groups to respect rate limits
      if (i + CONCURRENCY_LIMIT < batches.length) {
        await new Promise(resolve => setTimeout(resolve, 1000)); // 1 second delay between groups
      }
    }
  };

  await processBatchesWithConcurrency();

  logger.info('✅ Batched extraction complete:', {
    entityType,
    entitiesFound: allEntities.length,
    batchesProcessed: batches.length,
    fieldsExtracted: extractionFields
  });

  return {
    entities: allEntities,
    totalCount: allEntities.length,
    confidence: allEntities.length > 0 ? 0.9 : 0.3,
    metadata: {
      entityType,
      extractionMethod: 'llm-batched',
      fieldsExtracted: extractionFields
    }
  };
}

/**
 * Build extraction schema based on entity type
 */
function buildExtractionSchema(entityType: string, fields: string[]): any {
  const baseSchema: Record<string, any> = {
    identifier: { type: 'string', description: 'Unique identifier (PO number, invoice number, etc.)' }
  };

  // Add field-specific schemas
  if (fields.includes('deliveryDate') || fields.includes('all_fields')) {
    baseSchema.deliveryDate = { type: 'string', format: 'date', description: 'Delivery date' };
  }
  if (fields.includes('quantity') || fields.includes('all_fields')) {
    baseSchema.quantity = { type: 'number', description: 'Quantity ordered' };
  }
  if (fields.includes('total') || fields.includes('all_fields')) {
    baseSchema.total = { type: 'number', description: 'Total amount' };
  }
  if (fields.includes('date') || fields.includes('all_fields')) {
    baseSchema.date = { type: 'string', format: 'date', description: 'Document date' };
  }
  if (fields.includes('specification') || fields.includes('all_fields')) {
    baseSchema.specification = { type: 'string', description: 'Part specification code' };
  }

  return baseSchema;
}

/**
 * Build extraction prompt
 */
function buildExtractionPrompt(
  entityType: string,
  fields: string[],
  schema: any,
  chunksText: string,
  query?: string
): string {
  const entityName = entityType === 'purchase_order' ? 'Purchase Order' :
                     entityType === 'invoice' ? 'Invoice' :
                     entityType === 'contract' ? 'Contract' : 'Document';

  const fieldsList = fields.length > 0 && !fields.includes('all_fields')
    ? fields.join(', ')
    : 'all available fields';

  return `Extract all ${entityName} entities from the following document chunks. ${query ? `Focus on entities relevant to: "${query}"` : ''}

For each ${entityName}, extract:
${Object.entries(schema).map(([field, desc]: [string, any]) => 
  `- ${field}: ${desc.description || field}`
).join('\n')}

Document chunks:
${chunksText}

Return a JSON array of objects, one per ${entityName} found. Each object must have:
- identifier: The ${entityName} number/ID (required)
- All other fields from the schema above

Example for Purchase Orders:
[
  {
    "identifier": "PO2205000065",
    "deliveryDate": "2024-03-15",
    "quantity": 100,
    "specification": "MS16995-10B"
  },
  {
    "identifier": "PO2205000066",
    "deliveryDate": "2024-04-20",
    "quantity": 50,
    "specification": "MS16995-20"
  }
]

Return ONLY a JSON array, no other text:`;
}

/**
 * Map extracted data to StructuredEntity format
 */
function mapToStructuredEntities(
  extractedData: any[],
  chunks: SearchResult[],
  entityType: string,
  fields: string[]
): StructuredEntity[] {
  const entities: StructuredEntity[] = [];
  const seenIdentifiers = new Set<string>();

  for (const item of extractedData) {
    if (!item || typeof item !== 'object' || !item.identifier) {
      continue; // Skip invalid items
    }

    const identifier = String(item.identifier).trim();
    if (!identifier || seenIdentifiers.has(identifier)) {
      continue; // Skip duplicates
    }
    seenIdentifiers.add(identifier);

    // Find source chunk (try to match by identifier in text)
    let sourceChunk = chunks[0]; // Default to first chunk
    let bestMatch = 0;
    for (const chunk of chunks) {
      // Use original text from metadata if available (from compression)
      const textToUse = chunk.metadata?.originalText || chunk.text || '';
      const text = textToUse.toLowerCase();
      const identifierLower = identifier.toLowerCase();
      if (text.includes(identifierLower)) {
        const matchCount = (text.match(new RegExp(identifierLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
        if (matchCount > bestMatch) {
          bestMatch = matchCount;
          sourceChunk = chunk;
        }
      }
    }

    // Extract fields
    const entityFields: Record<string, any> = {};
    for (const field of fields.length > 0 && !fields.includes('all_fields') ? fields : Object.keys(item)) {
      if (field !== 'identifier' && item[field] !== undefined) {
        entityFields[field] = item[field];
      }
    }

    entities.push({
      identifier,
      entityType,
      fields: entityFields,
      sourceChunkId: sourceChunk.chunk_id || '',
      sourceDocId: sourceChunk.doc_id || '',
      confidence: 0.9
    });
  }

  return entities;
}

/**
 * Smart chunk filtering: Only keep chunks relevant to the query
 * Like reading a book - skip to relevant chapters, not entire book
 * 
 * SAFETY: Always keeps minimum chunks to prevent over-filtering
 */
function filterChunksByQueryRelevance(
  chunks: SearchResult[],
  querySpec: import('../types/queryTransformation').QuerySpec,
  entityType: string,
  extractionFields: string[]
): SearchResult[] {
  // Safety: If very few chunks, don't filter (avoid over-filtering)
  if (chunks.length <= 50) {
    logger.debug('📚 Small chunk set, skipping filtering to avoid over-filtering');
    return chunks;
  }

  // Extract search terms from query
  const identifiers = querySpec.exactIdentifiers || [];
  const parties = querySpec.parties || [];
  const queryText = (querySpec.query_text || '').toLowerCase();
  
  // Extract important keywords from query (exclude common words)
  const commonWords = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'all', 'each', 'every', 'show', 'find', 'locate', 'provide', 'list', 'get']);
  const queryWords = queryText
    .split(/\s+/)
    .filter(word => word.length > 3 && !commonWords.has(word))
    .slice(0, 10); // Limit to top 10 keywords

  // Score each chunk based on relevance
  interface ScoredChunk {
    chunk: SearchResult;
    score: number;
    hasIdentifier: boolean;
    hasParty: boolean;
  }

  const scoredChunks: ScoredChunk[] = chunks.map(chunk => {
    // Use original text from metadata if available (from compression)
    const textToUse = chunk.metadata?.originalText || chunk.text || '';
    const text = textToUse.toLowerCase();
    let score = 0;
    let hasIdentifier = false;
    let hasParty = false;

    // 1. Identifier matching (highest weight - 100 points)
    for (const identifier of identifiers) {
      const identifierLower = identifier.toLowerCase();
      // Exact match
      if (text.includes(identifierLower)) {
        score += 100;
        hasIdentifier = true;
        break; // Found at least one identifier
      }
      // Partial match (for identifiers with variations like "MS16995-10B" vs "MS16995-10")
      const identifierBase = identifierLower.replace(/[-_]/g, '');
      const textNormalized = text.replace(/[-_]/g, '');
      if (textNormalized.includes(identifierBase)) {
        score += 80; // Slightly lower weight for partial match
        hasIdentifier = true;
        break;
      }
    }

    // 2. Party matching (high weight - 50 points)
    for (const party of parties) {
      const partyLower = party.toLowerCase();
      if (text.includes(partyLower)) {
        score += 50;
        hasParty = true;
        break;
      }
    }

    // 3. Entity type pattern matching (medium weight - 30 points)
    if (entityType === 'purchase_order') {
      // Look for PO patterns
      if (/\bpo\s*#?\s*[a-z0-9-]+/i.test(text) || /\bpurchase\s+order\s*#?\s*[a-z0-9-]+/i.test(text)) {
        score += 30;
      }
    }
    if (entityType === 'invoice') {
      // Look for invoice patterns
      if (/\binvoice\s*#?\s*[a-z0-9-]+/i.test(text) || /\binv\s*#?\s*[a-z0-9-]+/i.test(text)) {
        score += 30;
      }
    }

    // 4. Query keyword matching (lower weight - 10 points per keyword)
    for (const keyword of queryWords) {
      if (text.includes(keyword)) {
        score += 10;
      }
    }

    // 5. Keep original relevance score (weighted lower - 0.1x)
    score += (chunk.score || 0) * 0.1;

    return { chunk, score, hasIdentifier, hasParty };
  });

  // Sort by relevance score (highest first)
  scoredChunks.sort((a, b) => b.score - a.score);

  // Filtering strategy:
  // 1. Always include chunks with identifiers/parties (score >= 50)
  // 2. Include top N by combined score (fallback)
  // 3. Ensure minimum coverage (never filter to 0)
  const MIN_SCORE_FOR_INCLUSION = 50; // Chunks with identifiers/parties
  const MIN_CHUNKS_PER_DOC = 30; // Minimum chunks to ensure coverage
  const MAX_CHUNKS_PER_DOC = 200; // Maximum chunks (reduced from 500)

  const filtered: SearchResult[] = [];
  const highScoreChunks: SearchResult[] = [];
  const fallbackChunks: SearchResult[] = [];

  // Separate high-score chunks from fallback chunks
  for (const { chunk, score, hasIdentifier, hasParty } of scoredChunks) {
    if (score >= MIN_SCORE_FOR_INCLUSION || hasIdentifier || hasParty) {
      highScoreChunks.push(chunk);
    } else {
      fallbackChunks.push(chunk);
    }
  }

  // Strategy 1: Add all high-score chunks (identifiers/parties/keywords)
  filtered.push(...highScoreChunks);

  // Strategy 2: If we have too few chunks, add top fallback chunks
  if (filtered.length < MIN_CHUNKS_PER_DOC) {
    const needed = MIN_CHUNKS_PER_DOC - filtered.length;
    filtered.push(...fallbackChunks.slice(0, needed));
  }

  // Strategy 3: Limit to maximum (already sorted by score)
  if (filtered.length > MAX_CHUNKS_PER_DOC) {
    filtered.splice(MAX_CHUNKS_PER_DOC);
  }

  // Log filtering effectiveness
  const reductionPercent = ((chunks.length - filtered.length) / chunks.length * 100).toFixed(1);
  logger.info(`🎯 Smart filtering for document: ${chunks.length} → ${filtered.length} chunks (${reductionPercent}% reduction)`, {
    identifiers: identifiers.length,
    parties: parties.length,
    keywords: queryWords.length,
    highScoreChunks: highScoreChunks.length,
    fallbackChunks: fallbackChunks.length,
    avgScore: scoredChunks[0]?.score || 0
  });

  // Safety check: Never return empty array
  if (filtered.length === 0) {
    logger.warn('⚠️ Filtering resulted in 0 chunks, using top 30 by score as fallback');
    return chunks.slice(0, 30);
  }

  return filtered;
}

/**
 * Extract structured line items from all chunks (for deterministic mode)
 * Groups chunks by document and extracts structured data from each document
 */
export interface StructuredLineItem {
  poNumber?: string;
  invoiceNumber?: string;
  specCode?: string;
  partNumber?: string;
  quantity?: number;
  manufacturer?: string;
  deliveryDate?: string;
  amount?: number;
  sourceDocId: string;
  sourceChunkId: string;
  sourceFileName?: string;
}

export async function extractStructuredDataFromChunks(
  chunks: SearchResult[],
  querySpec: import('../types/queryTransformation').QuerySpec
): Promise<StructuredLineItem[]> {
  logger.info('🔄 Extracting structured data from all chunks:', {
    totalChunks: chunks.length,
    hasChunks: chunks.length > 0,
    sampleChunkIds: chunks.slice(0, 3).map(c => c.chunk_id).filter(Boolean)
  });

  if (chunks.length === 0) {
    logger.warn('⚠️ No chunks provided to structured extraction');
    return [];
  }

  const allLineItems: StructuredLineItem[] = [];

  // Determine entity type from query
  const docTypes = querySpec.filters?.doc_types || [];
  const entityType = docTypes.includes('invoice') 
    ? 'invoice' 
    : docTypes.includes('purchase_order')
    ? 'purchase_order'
    : 'document';

  // Determine extraction fields based on query requirements
  const extractionFields = determineExtractionFields(querySpec);

  logger.info('📋 Extraction configuration:', {
    entityType,
    extractionFields,
    docTypes,
    hasIdentifiers: (querySpec.exactIdentifiers?.length || 0) > 0,
    identifiers: querySpec.exactIdentifiers
  });

  // Pre-filter chunks based on query relevance
  let chunksToProcess = filterChunksByQueryRelevance(
    chunks,
    querySpec,
    entityType,
    extractionFields
  );
  
  logger.info('📊 Chunks after filtering:', {
    originalCount: chunks.length,
    filteredCount: chunksToProcess.length,
    reduction: chunks.length > 0 ? ((chunks.length - chunksToProcess.length) / chunks.length * 100).toFixed(1) + '%' : '0%'
  });

  // SAFEGUARD: Limit chunks to prevent token limit issues
  // For exhaustive queries, use higher limit (2000 vs 500)
  const requiresExhaustive = isExhaustiveQuery(querySpec);
  const MAX_CHUNKS = requiresExhaustive 
    ? STRUCTURED_EXTRACTION_LIMITS.EXHAUSTIVE 
    : STRUCTURED_EXTRACTION_LIMITS.NORMAL;
  
  logger.info('📊 Structured extraction limit configuration:', {
    requiresExhaustive,
    maxChunks: MAX_CHUNKS,
    chunksToProcess: chunksToProcess.length
  });
  
  if (chunksToProcess.length > MAX_CHUNKS) {
    if (requiresExhaustive) {
      logger.info(`📊 Exhaustive query with ${chunksToProcess.length} chunks (exceeds normal limit of ${STRUCTURED_EXTRACTION_LIMITS.NORMAL}), processing up to ${MAX_CHUNKS} chunks`);
    } else {
      logger.warn(`⚠️ Too many chunks (${chunksToProcess.length}), limiting to top ${MAX_CHUNKS} by relevance for non-exhaustive query`);
    }
    chunksToProcess = [...chunksToProcess]
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, MAX_CHUNKS);
  }

  if (chunksToProcess.length === 0) {
    logger.warn('⚠️ All chunks filtered out, no chunks to process for extraction');
    return [];
  }

  // Extract structured entities from all chunks
  logger.info('🔄 Starting structured entity extraction:', {
    chunksToProcess: chunksToProcess.length,
    entityType,
    extractionFields: extractionFields.length
  });
  
  const extractionResult = await extractStructuredEntities(
    chunksToProcess,
    entityType,
    extractionFields,
    querySpec.query_text
  );

  logger.info('✅ Structured entity extraction result:', {
    entitiesFound: extractionResult.entities.length,
    totalCount: extractionResult.totalCount,
    confidence: extractionResult.confidence
  });

  // Map to StructuredLineItem format
  // Create a map to track source file names by doc_id
  const docFileNameMap = new Map<string, string>();
  for (const chunk of chunks) {
    if (chunk.doc_id && chunk.original_file_name && !docFileNameMap.has(chunk.doc_id)) {
      docFileNameMap.set(chunk.doc_id, chunk.original_file_name);
    }
  }

  for (const entity of extractionResult.entities) {
    const lineItem: StructuredLineItem = {
      sourceDocId: entity.sourceDocId,
      sourceChunkId: entity.sourceChunkId,
      sourceFileName: docFileNameMap.get(entity.sourceDocId)
    };

    // Extract PO number
    if (entityType === 'purchase_order') {
      lineItem.poNumber = entity.identifier;
    } else if (entity.fields.poNumber || entity.fields.po_number) {
      lineItem.poNumber = entity.fields.poNumber || entity.fields.po_number;
    }

    // Extract invoice number
    if (entityType === 'invoice') {
      lineItem.invoiceNumber = entity.identifier;
    } else if (entity.fields.invoiceNumber || entity.fields.invoice_number) {
      lineItem.invoiceNumber = entity.fields.invoiceNumber || entity.fields.invoice_number;
    }

    // Extract other fields
    if (entity.fields.specification || entity.fields.specCode || entity.fields.spec_code) {
      lineItem.specCode = entity.fields.specification || entity.fields.specCode || entity.fields.spec_code;
    }
    if (entity.fields.partNumber || entity.fields.part_number) {
      lineItem.partNumber = entity.fields.partNumber || entity.fields.part_number;
    }
    if (entity.fields.quantity !== undefined) {
      lineItem.quantity = typeof entity.fields.quantity === 'number' 
        ? entity.fields.quantity 
        : parseInt(entity.fields.quantity);
    }
    if (entity.fields.manufacturer) {
      lineItem.manufacturer = entity.fields.manufacturer;
    }
    if (entity.fields.deliveryDate || entity.fields.delivery_date) {
      lineItem.deliveryDate = entity.fields.deliveryDate || entity.fields.delivery_date;
    }
    if (entity.fields.total || entity.fields.amount) {
      lineItem.amount = typeof entity.fields.total === 'number'
        ? entity.fields.total
        : typeof entity.fields.amount === 'number'
        ? entity.fields.amount
        : parseFloat(entity.fields.total || entity.fields.amount || '0');
    }

    allLineItems.push(lineItem);
  }

  logger.info('✅ Structured data extraction complete:', {
    lineItems: allLineItems.length,
    uniquePOs: new Set(allLineItems.map(i => i.poNumber).filter(Boolean)).size,
    uniqueInvoices: new Set(allLineItems.map(i => i.invoiceNumber).filter(Boolean)).size,
    uniqueDocs: new Set(allLineItems.map(i => i.sourceDocId)).size
  });

  return allLineItems;
}

/**
 * Determine which fields to extract based on query requirements
 */
/**
 * Determine if structured extraction is needed using LLM-based semantic analysis
 * Replaces hardcoded keyword matching with intelligent semantic understanding
 * Works across languages without translation-specific code
 */
export async function isStructuredExtractionNeeded(querySpec: import('../types/queryTransformation').QuerySpec): Promise<boolean> {
  // If needsStructuredOutput flag is explicitly set, trust it (set by task planning)
  if (querySpec.retrievalCharacteristics?.needsStructuredOutput) {
    logger.info('✅ Structured extraction needed: Flag explicitly set');
    return true;
  }

  // If taskType is STRUCTURED_LISTING, trust it
  if (querySpec.taskType === 'STRUCTURED_LISTING') {
    logger.info('✅ Structured extraction needed: Task type is STRUCTURED_LISTING');
    return true;
  }

  // Use LLM to detect if structured extraction is needed semantically
  try {
    const query = querySpec.query_text || '';
    const prompt = buildStructuredExtractionDetectionPrompt(query, querySpec);

    const service = await getAIService();
    const response = await service.chat([
      { role: 'user', content: prompt }
    ], {
      maxTokens: 300,
      temperature: 0.1 // Low temperature for consistent detection
    });

    const result = parseStructuredExtractionDetection(response.text);
    
    logger.info('🧠 LLM structured extraction detection:', {
      needed: result.needed,
      confidence: result.confidence,
      reasoning: result.reasoning?.substring(0, 100)
    });

    return result.needed;
  } catch (error) {
    logger.error('❌ Structured extraction detection failed, using conservative fallback:', error);
    // Conservative fallback: assume not needed
    return false;
  }
}

/**
 * Build prompt for structured extraction detection
 */
function buildStructuredExtractionDetectionPrompt(
  query: string,
  querySpec: import('../types/queryTransformation').QuerySpec
): string {
  const hasExactIdentifiers = (querySpec.exactIdentifiers?.length || 0) > 0;
  const identifiers = hasExactIdentifiers ? querySpec.exactIdentifiers?.join(', ') : 'None';
  const intent = querySpec.intent || 'GENERAL_QA';

  return `You are an expert at detecting when a query requires structured data extraction.

## User Query:
"${query}"

## Query Context:
- Intent: ${intent}
- Has Exact Identifiers (PO numbers, invoice numbers, etc.): ${hasExactIdentifiers ? 'Yes - ' + identifiers : 'No'}

## Structured Extraction is NEEDED when:

1. Query asks for specific fields to be extracted and listed:
   - "Find all invoices with their invoice numbers, PO numbers, quantities, and prices"
   - "List all purchase orders with delivery dates and quantities"
   - "For each occurrence, provide the part number, quantity, and manufacturer"
   - "Show me all invoices and their corresponding PO numbers"

2. Query asks for structured enumeration:
   - "List all", "for each", "provide for each", "identify every"
   - "Show all X with their Y, Z, and W"
   - "For each X, provide Y and Z"

3. Query asks for cross-referenced structured data:
   - "All invoices for PO number X"
   - "All POs with their corresponding invoice numbers"

## Structured Extraction is NOT needed when:

1. Query is a simple "find" or "locate" without field extraction:
   - "Find the invoice for PO X" (just finding, not extracting fields)
   - "Locate documents mentioning part number Y" (just locating, not extracting)

2. Query asks for summary or general information:
   - "What is the status of PO X?"
   - "Tell me about invoice Y"

## CRITICAL: Language-Agnostic Detection

- Understand intent semantically, not by keywords
- Works for English, Korean, and other languages
- Detect structured data needs even when keywords are missing or translated
- Focus on what the user wants, not specific words they use

## Your Task:

Analyze the query semantically and determine if structured extraction is needed.

Return JSON:
{
  "needed": true or false,
  "confidence": 0.0-1.0,
  "reasoning": "Brief explanation of why structured extraction is or isn't needed",
  "fields": ["field1", "field2"] or null (if needed, list the fields that should be extracted)
}`;
}

/**
 * Parse LLM response for structured extraction detection
 */
function parseStructuredExtractionDetection(responseText: string): {
  needed: boolean;
  confidence: number;
  reasoning?: string;
} {
  try {
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { needed: false, confidence: 0.3 };
    }

    const parsed = JSON.parse(jsonMatch[0]);
    return {
      needed: parsed.needed === true,
      confidence: Math.max(0, Math.min(1, parsed.confidence ?? 0.5)),
      reasoning: parsed.reasoning
    };
  } catch (error) {
    logger.error('Failed to parse structured extraction detection response:', error);
    return { needed: false, confidence: 0.3 };
  }
}

function determineExtractionFields(querySpec: import('../types/queryTransformation').QuerySpec): string[] {
  const query = (querySpec.query_text || '').toLowerCase();
  const fields: string[] = [];

  // Check query for required fields
  if (query.includes('part number') || query.includes('part #')) {
    fields.push('partNumber');
  }
  if (query.includes('quantity') || query.includes('qty')) {
    fields.push('quantity');
  }
  if (query.includes('manufacturer')) {
    fields.push('manufacturer');
  }
  if (query.includes('delivery date') || query.includes('delivery')) {
    fields.push('deliveryDate');
  }
  if (query.includes('amount') || query.includes('total') || query.includes('cost') || query.includes('price')) {
    fields.push('total');
  }
  if (query.includes('specification') || query.includes('spec')) {
    fields.push('specification');
  }
  if (query.includes('po') || query.includes('purchase order')) {
    fields.push('poNumber');
  }
  if (query.includes('invoice')) {
    fields.push('invoiceNumber');
  }

  // If no specific fields mentioned, extract all
  if (fields.length === 0) {
    fields.push('all_fields');
  }

  return fields;
}

/**
 * Fallback: Extract entities using regex patterns
 */
function extractWithRegex(
  chunks: SearchResult[],
  entityType: string,
  fields: string[]
): StructuredExtractionResult {
  const entities: StructuredEntity[] = [];
  const seenIdentifiers = new Set<string>();

  // PO number patterns
  const poPattern = /(?:PO|Purchase Order|P\.O\.)[\s:]*([A-Z0-9\-]+)/gi;
  // Invoice number patterns
  const invoicePattern = /(?:Invoice|INV)[\s:]*([A-Z0-9\-]+)/gi;
  // Date patterns
  const datePattern = /(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4})/g;
  // Quantity patterns
  const quantityPattern = /(?:Quantity|Qty|QTY)[\s:]*(\d+)/gi;
  // Specification patterns (MS codes, etc.)
  const specPattern = /(MS\d+[-\d]*[A-Z]?|[A-Z]{2,}\d+[-\d]*[A-Z]?)/gi;

  for (const chunk of chunks) {
    // Use original text from metadata if available (from compression)
    const text = chunk.metadata?.originalText || chunk.text || '';
    
    // Extract identifiers based on entity type
    let identifierPattern = poPattern;
    if (entityType === 'invoice') {
      identifierPattern = invoicePattern;
    }

    const identifierMatches = text.matchAll(identifierPattern);
    for (const match of identifierMatches) {
      const identifier = match[1].trim();
      if (!identifier || seenIdentifiers.has(identifier)) {
        continue;
      }
      seenIdentifiers.add(identifier);

      // Extract fields from surrounding text
      const entityFields: Record<string, any> = {};
      
      if (fields.includes('deliveryDate') || fields.includes('all_fields')) {
        const dates = text.match(datePattern);
        if (dates && dates.length > 0) {
          entityFields.deliveryDate = dates[0];
        }
      }
      
      if (fields.includes('quantity') || fields.includes('all_fields')) {
        const qtyMatch = text.match(quantityPattern);
        if (qtyMatch) {
          entityFields.quantity = parseInt(qtyMatch[1]);
        }
      }
      
      if (fields.includes('specification') || fields.includes('all_fields')) {
        const specs = text.match(specPattern);
        if (specs && specs.length > 0) {
          entityFields.specification = specs[0];
        }
      }

      entities.push({
        identifier,
        entityType,
        fields: entityFields,
        sourceChunkId: chunk.chunk_id || '',
        sourceDocId: chunk.doc_id || '',
        confidence: 0.6 // Lower confidence for regex extraction
      });
    }
  }

  return {
    entities,
    totalCount: entities.length,
    confidence: entities.length > 0 ? 0.6 : 0.3,
    metadata: {
      entityType,
      extractionMethod: 'regex',
      fieldsExtracted: fields
    }
  };
}

