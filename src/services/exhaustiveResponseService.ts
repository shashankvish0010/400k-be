/**
 * Exhaustive Response Service
 * 
 * Handles exhaustive queries that exceed LLM context window limits
 * by processing chunks in batches and aggregating results.
 */

import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import { ChatResponse, RagContext } from './aiService';
import { detectContextWindowOverflow, calculateOptimalBatchSize } from '../utils/contextWindowDetection';
import { BATCH_PROCESSING_CONFIG } from '../config/retrievalConfig';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { isCircuitOpen, recordSuccess, recordFailure } from '../utils/circuitBreaker';
import { buildRagMessages } from './helpers/ragHelpers';
import { extractStructuredDataFromChunks } from './structuredExtractionService';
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
 * Batch processing result
 */
export interface BatchResult {
  batchIndex: number;
  chunks: SearchResult[];
  summary: string;
  extractedData?: any[];
  confidence: number;
}

/**
 * Aggregated data from all batches
 */
export interface AggregatedData {
  summaries: string[];
  extractedData: any[];
  totalChunks: number;
  processedBatches: number;
}

/**
 * Response options
 */
export interface ResponseOptions {
  model?: string;
  temperature?: number;
  tenantId?: string;
  docId?: string;
}

/**
 * Generate exhaustive response with batch processing
 * 
 * @param userQuery - User query
 * @param chunks - All chunks to process
 * @param querySpec - Query specification
 * @param options - Response options
 * @returns Chat response
 */
export async function generateExhaustiveResponse(
  userQuery: string,
  chunks: SearchResult[],
  querySpec: QuerySpec,
  options: ResponseOptions = {}
): Promise<ChatResponse> {
  const featureName = 'exhaustive_batch_processing';
  
  // Check circuit breaker
  if (isCircuitOpen(featureName)) {
    logger.warn('Circuit breaker open for exhaustive batch processing, falling back to master-slave');
    throw new Error('Circuit breaker open');
  }
  
  logger.info('🔄 Starting exhaustive response generation with batch processing:', {
    query: userQuery.substring(0, 100),
    totalChunks: chunks.length,
    requiresExhaustive: querySpec.retrievalCharacteristics?.requiresExhaustiveRetrieval
  });

  try {
    const model = options.model || 'gpt-4o';
    
    // Detect context window overflow
    const overflowDetection = detectContextWindowOverflow(chunks, model, userQuery);
    
    if (!overflowDetection.shouldUseBatchProcessing && chunks.length <= 100) {
      logger.info('✅ Context fits within window, using direct processing');
      // Fallback to direct processing if it fits
      const service = await getAIService();
      
      // Build RagContext from chunks
      const ragContext: RagContext = {
        retrievedContexts: chunks.map(chunk => ({
          id: chunk.chunk_id || '',
          chunk_id: chunk.chunk_id,
          doc_id: chunk.doc_id,
          original_file_name: chunk.original_file_name,
          text: chunk.text || '',
          score: chunk.score,
          page_number: chunk.page_number,
          section_title: chunk.section_title,
          s3_url: chunk.s3_url,
          metadata: chunk.metadata
        }))
      };
      
      const messages = buildRagMessages(userQuery, ragContext, undefined, querySpec);
      const response = await service.chat(messages, {
        model,
        temperature: options.temperature || 0
      });
      recordSuccess(featureName);
      return response;
    }
    
    // Determine batch size
    const batchSize = overflowDetection.recommendedBatchSize || BATCH_PROCESSING_CONFIG.DEFAULT_BATCH_SIZE;
    logger.info('📊 Batch processing configuration:', {
      totalChunks: chunks.length,
      batchSize,
      estimatedBatches: Math.ceil(chunks.length / batchSize)
    });
    
    // Split chunks into batches
    const batches = splitIntoBatches(chunks, batchSize);
    
    // Process batches in parallel (with concurrency limit)
    const batchResults = await processBatchesInParallel(
      batches,
      userQuery,
      querySpec,
      model,
      options
    );
    
    // Aggregate results
    const aggregatedData = mergeBatchResults(batchResults);
    
    // Generate final comprehensive response
    const finalResponse = await generateFinalComprehensiveResponse(
      userQuery,
      aggregatedData,
      querySpec,
      model,
      options
    );
    
    recordSuccess(featureName);
    
    logger.info('✅ Exhaustive response generation complete:', {
      totalChunks: chunks.length,
      processedBatches: batchResults.length,
      finalResponseLength: finalResponse.length
    });
    
    return {
      text: finalResponse,
      model,
      usage: {
        inputTokens: 0, // Will be calculated if needed
        outputTokens: 0,
        totalTokens: 0
      }
    };
  } catch (error) {
    recordFailure(featureName);
    logger.error('❌ Exhaustive response generation failed:', error);
    throw error;
  }
}

/**
 * Split chunks into batches
 */
function splitIntoBatches(chunks: SearchResult[], batchSize: number): SearchResult[][] {
  const batches: SearchResult[][] = [];
  
  for (let i = 0; i < chunks.length; i += batchSize) {
    batches.push(chunks.slice(i, i + batchSize));
  }
  
  return batches;
}

/**
 * Process batches in parallel with concurrency limit
 */
async function processBatchesInParallel(
  batches: SearchResult[][],
  query: string,
  querySpec: QuerySpec,
  model: string,
  options: ResponseOptions
): Promise<BatchResult[]> {
  const concurrency = BATCH_PROCESSING_CONFIG.MAX_CONCURRENCY;
  const results: BatchResult[] = [];
  
  // Process batches with concurrency limit
  for (let i = 0; i < batches.length; i += concurrency) {
    const batchGroup = batches.slice(i, i + concurrency);
    
    const batchPromises = batchGroup.map(async (batch, groupIndex) => {
      const batchIndex = i + groupIndex;
      return processBatch(batch, batchIndex, query, querySpec, model, options);
    });
    
    const batchResults = await Promise.allSettled(batchPromises);
    
    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        logger.error('❌ Batch processing failed:', result.reason);
        // Create error result
        results.push({
          batchIndex: -1,
          chunks: [],
          summary: `Error processing batch: ${result.reason}`,
          confidence: 0
        });
      }
    }
  }
  
  // Sort by batch index
  results.sort((a, b) => a.batchIndex - b.batchIndex);
  
  return results;
}

/**
 * Process a single batch
 */
async function processBatch(
  chunks: SearchResult[],
  batchIndex: number,
  query: string,
  querySpec: QuerySpec,
  model: string,
  options: ResponseOptions
): Promise<BatchResult> {
  logger.debug(`🔄 Processing batch ${batchIndex + 1}:`, {
    chunkCount: chunks.length
  });
  
  try {
    const service = await getAIService();
    
    // Build RagContext from chunks for this batch
    const ragContext: RagContext = {
      retrievedContexts: chunks.map(chunk => ({
        id: chunk.chunk_id || '',
        chunk_id: chunk.chunk_id,
        doc_id: chunk.doc_id,
        original_file_name: chunk.original_file_name,
        text: chunk.text || '',
        score: chunk.score,
        page_number: chunk.page_number,
        section_title: chunk.section_title,
        s3_url: chunk.s3_url,
        metadata: chunk.metadata
      }))
    };
    
    // Build messages for this batch
    const messages = buildRagMessages(query, ragContext, undefined, querySpec);
    
    // Determine if we need structured extraction
    const needsStructured = querySpec.retrievalCharacteristics?.needsStructuredOutput === true;
    
    if (needsStructured) {
      // For structured queries, extract data first
      const extractedData = await extractStructuredDataFromChunks(chunks, querySpec);
      
      // Generate summary of extracted data
      const summaryPrompt = `Summarize the following extracted data from batch ${batchIndex + 1}:

${JSON.stringify(extractedData, null, 2)}

Provide a concise summary of the key information found in this batch.`;
      
      const summaryResponse = await service.chat([
        { role: 'user', content: summaryPrompt }
      ], {
        model,
        temperature: options.temperature || 0,
        maxTokens: 1000
      });
      
      return {
        batchIndex,
        chunks,
        summary: summaryResponse.text,
        extractedData,
        confidence: 0.9
      };
    } else {
      // For non-structured queries, generate summary
      const summaryPrompt = `You are processing batch ${batchIndex + 1} of ${Math.ceil(chunks.length / (BATCH_PROCESSING_CONFIG.DEFAULT_BATCH_SIZE || 500))} batches for the following query:

Query: "${query}"

Document chunks in this batch:
${chunks.map((c, i) => `[Chunk ${i + 1}]\n${c.text || ''}`).join('\n\n---\n\n')}

Provide a comprehensive summary of the information in this batch that is relevant to the query. Focus on key facts, details, and insights.`;
      
      const summaryResponse = await service.chat([
        { role: 'user', content: summaryPrompt }
      ], {
        model,
        temperature: options.temperature || 0,
        maxTokens: 2000
      });
      
      return {
        batchIndex,
        chunks,
        summary: summaryResponse.text,
        confidence: 0.9
      };
    }
  } catch (error) {
    logger.error(`❌ Failed to process batch ${batchIndex + 1}:`, error);
    return {
      batchIndex,
      chunks,
      summary: `Error processing batch: ${error instanceof Error ? error.message : String(error)}`,
      confidence: 0
    };
  }
}

/**
 * Merge results from all batches
 */
function mergeBatchResults(batchResults: BatchResult[]): AggregatedData {
  const summaries: string[] = [];
  const extractedData: any[] = [];
  
  for (const result of batchResults) {
    if (result.summary) {
      summaries.push(result.summary);
    }
    if (result.extractedData && Array.isArray(result.extractedData)) {
      extractedData.push(...result.extractedData);
    }
  }
  
  return {
    summaries,
    extractedData,
    totalChunks: batchResults.reduce((sum, r) => sum + r.chunks.length, 0),
    processedBatches: batchResults.length
  };
}

/**
 * Generate final comprehensive response from aggregated data
 */
async function generateFinalComprehensiveResponse(
  query: string,
  aggregatedData: AggregatedData,
  querySpec: QuerySpec,
  model: string,
  options: ResponseOptions
): Promise<string> {
  logger.info('🔄 Generating final comprehensive response:', {
    summaries: aggregatedData.summaries.length,
    extractedDataItems: aggregatedData.extractedData.length,
    totalChunks: aggregatedData.totalChunks
  });
  
  const service = await getAIService();
  const needsStructured = querySpec.retrievalCharacteristics?.needsStructuredOutput === true;
  
  if (needsStructured && aggregatedData.extractedData.length > 0) {
    // For structured queries, format the extracted data
    const formattingPrompt = `You have processed ${aggregatedData.processedBatches} batches containing ${aggregatedData.totalChunks} document chunks to answer the following query:

Query: "${query}"

Extracted Data:
${JSON.stringify(aggregatedData.extractedData, null, 2)}

Provide a comprehensive, well-formatted response that addresses the query using the extracted data. Format the response clearly with tables or lists where appropriate.`;
    
    const response = await service.chat([
      { role: 'user', content: formattingPrompt }
    ], {
      model,
      temperature: options.temperature || 0,
      maxTokens: 4000
    });
    
    return response.text;
  } else {
    // For non-structured queries, synthesize summaries
    const synthesisPrompt = `You have processed ${aggregatedData.processedBatches} batches containing ${aggregatedData.totalChunks} document chunks to answer the following query:

Query: "${query}"

Batch Summaries:
${aggregatedData.summaries.map((s, i) => `[Batch ${i + 1}]\n${s}`).join('\n\n---\n\n')}

Synthesize a comprehensive, coherent response that addresses the query using information from all batches. Ensure the response is complete and covers all relevant information found across all batches.`;
    
    const response = await service.chat([
      { role: 'user', content: synthesisPrompt }
    ], {
      model,
      temperature: options.temperature || 0,
      maxTokens: 4000
    });
    
    return response.text;
  }
}
