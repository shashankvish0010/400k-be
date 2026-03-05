import { QuerySpec } from '../types/queryTransformation';
import { CleanRAGContext } from './retrievalService';
import { ChatResponse, ChatRequestOptions, ChatMessage } from './aiService';
import { buildRagMessages } from './helpers/ragHelpers';
import { buildSources, buildGroupedSources, aggregateDocumentMatches } from './helpers/responseHelpers';
import { selectModelByTokenCount, selectChunksForLLM } from '../utils/contextWindowManager';
import { getDefaultModel } from '../utils/modelUtils';
import { HYBRID_MODEL_CONFIG } from '../config/retrievalConfig';
import {
  getCachedLLMResponse,
  setCachedLLMResponse,
  generateCacheKey
} from './ragCacheService';
import logger from '../utils/logger';
import { routeToResponseWorkflowCached } from './intelligentResponseRouter';
import { processTemporalQuery } from './temporalReasoningService';
import { processWithMasterSlave } from './masterSlaveRagService';
import { processWithRLM } from './rlmResponseService';
import crypto from 'crypto';
import { extractStructuredDataFromChunks } from './structuredExtractionService';
import aiService from './aiService';
import { ProgressCallback } from '../types/progressTypes';
import { FEATURE_FLAGS } from '../config/featureFlags';
import { runCRAGGatekeeper, getCRAGRootSystemPrompt } from './cragGatekeeperService';

/**
 * Response generation options
 */
export interface ResponseOptions {
  tenantId?: string;
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>;
  attachedDocuments?: Array<{ docId: string; docName: string; s3Key: string; uploadedAt: string }>;
  model?: string;
  progressCallback?: ProgressCallback; // Optional progress callback for chain of thoughts
  bucket?: string;
}

/**
 * Main entry point: Generate response
 * Conditionally uses master-slave or direct processing
 */
export async function generateResponse(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  options: ResponseOptions
): Promise<ChatResponse> {
  const startTime = Date.now();

  logger.info('💬 Starting response generation:', {
    query: userQuery.substring(0, 100),
    chunkCount: ragContext.chunks.length,
    documentCount: ragContext.documents.length,
    estimatedTokens: ragContext.metadata.estimatedTokens,
    compressionApplied: ragContext.metadata.compressionApplied,
    compressionTiers: ragContext.metadata.compressionTiers,
    hasChunks: ragContext.chunks.length > 0,
    sampleChunkIds: ragContext.chunks.slice(0, 3).map(c => c.chunk_id).filter(Boolean),
    sampleDocIds: ragContext.documents.slice(0, 3).map(d => d.doc_id).filter(Boolean)
  });

  // CRITICAL: If no chunks retrieved, do NOT invent an answer; return a no-evidence response.
  if (ragContext.chunks.length === 0) {
    logger.warn('⚠️ No chunks in RAG context; returning no-evidence response (no fabrication).', {
      query: userQuery.substring(0, 120),
      intent: querySpec.intent,
      parties: querySpec.parties,
      exactIdentifiers: querySpec.exactIdentifiers
    });
    return {
      text: 'No matching documents were found for this query. Please broaden the search or provide additional documents.',
      model: getDefaultModel(),
      sources: [],
      documentMatches: [],
      llmContextChunkIds: [],
      usage: {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined
      },
      processingInfo: {
        pendingCount: 0,
        processingCount: 0
      }
    };
  }

  try {
    const routingDecision = await routeToResponseWorkflowCached(
      userQuery,
      ragContext,
      querySpec,
      options.tenantId  // Risk 5 fix: pass tenantId for correct cache scoping
    );

    logger.info('🧠 Intelligent routing decision:', {
      workflow: routingDecision.workflow,
      confidence: routingDecision.confidence,
      reasoning: routingDecision.reasoning.substring(0, 150)
    });

    let response: ChatResponse;

    // Route to appropriate workflow based on LLM decision
    switch (routingDecision.workflow) {
      case 'TEMPORAL':
        logger.info('🕐 Routing to temporal reasoning workflow');
        const temporalResult = await processTemporalQuery(
          userQuery,
          ragContext.chunks,
          querySpec
        );

        const sources = await buildSources(ragContext.chunks, options.bucket);
        const groupedSources = await buildGroupedSources(ragContext.chunks, options.bucket);
        const llmContextChunkIds = temporalResult.events.map(e => e.sourceChunkId).filter(Boolean) as string[];
        const documentMatches = aggregateDocumentMatches(ragContext.chunks, {
          llmContextChunkIds,
          responseText: temporalResult.answer,
          useEnhancedRanking: true
        });

        // ✅ LAYER 3: Use Gemini model name for temporal responses (for consistency)
        const temporalModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
          ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
          : getDefaultModel();

        response = {
          text: temporalResult.answer,
          model: temporalModel,
          sources,
          groupedSources,
          documentMatches,
          llmContextChunkIds,
          usage: {
            inputTokens: undefined,
            outputTokens: undefined,
            totalTokens: undefined
          }
        };
        break;

      case 'STRUCTURED_EXTRACTION':
        logger.info('📊 Routing to structured extraction workflow');
        response = await generateStructuredResponse(
          userQuery,
          ragContext,
          querySpec,
          options
        );
        break;

      case 'MASTER_SLAVE':
        logger.info('🎯 Routing to master-slave architecture');
        response = await generateMasterSlaveResponse(
          userQuery,
          ragContext,
          querySpec,
          options
        );
        break;

      case 'RECURSIVE_LLM':
        logger.info('🔄 Routing to Recursive Language Model (RLM) architecture');
        response = await generateRLMResponse(
          userQuery,
          ragContext,
          querySpec,
          options
        );
        break;

      case 'REPL_RLM':
        logger.info('🐍 Routing to REPL-based RLM architecture');
        response = await generateReplRLMResponse(
          userQuery,
          ragContext,
          querySpec,
          options
        );
        break;

      case 'DIRECT':
      default:
        logger.info('📝 Routing to direct response generation');
        response = await generateDirectResponse(
          userQuery,
          ragContext,
          querySpec,
          options
        );
        break;
    }

    // ✅ NEW: Validate and enhance response quality for small-context responses only.
    // Risk 8 fix: For RLM / MASTER_SLAVE large-context responses, the answer already comes
    // from comprehensive multi-step document analysis. Re-enhancing with just 5 chunk snippets
    // risks introducing hallucinations from a tiny, potentially unrelated context sample.
    // Only enhance if context is small enough that a single-pass LLM can reliably verify it.
    const ENHANCE_MAX_CHUNKS = parseInt(process.env.RESPONSE_ENHANCE_MAX_CHUNKS || '50', 10);
    if (ragContext.chunks.length <= ENHANCE_MAX_CHUNKS) {
      response.text = await validateAndEnhanceResponse(
        response.text,
        userQuery,
        ragContext,
        querySpec
      );
    } else {
      logger.info(`ℹ️ Skipping response enhancement for large context (${ragContext.chunks.length} chunks > ${ENHANCE_MAX_CHUNKS} limit) to prevent hallucination risk.`);
    }

    // ✅ NEW: Enforce plain text strict formatting by stripping common markdown symbols
    if (response && typeof response.text === 'string') {
      response.text = response.text
        // Remove bold identifiers
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/__(.*?)__/g, '$1')
        // Remove header hash marks at the start of lines
        .replace(/^#{1,6}\s+/gm, '')
        // Remove horizontal lines
        .replace(/^\s*[-*_]{3,}\s*$/gm, '')
        // Replace bullet points (dash or asterisk) with standard text indent/newlines
        .replace(/^\s*[-*]\s+/gm, '  ');
    }

    const generationTime = Date.now() - startTime;
    logger.info('✅ Response generation complete:', {
      generationTime,
      model: response.model,
      textLength: response.text.length,
      sourcesCount: response.sources?.length || 0
    });

    return response;
  } catch (error) {
    logger.error('❌ Response generation failed:', error);
    throw error;
  }
}

// Note: Master-slave decision is now handled by intelligent router
// These functions are kept for backward compatibility but routing is LLM-based

/**
 * Generate response using master-slave architecture
 * Note: Master-slave responses are not cached due to complexity and iterative nature
 */
/**
 * ✅ OPTIMIZATION: Intelligently aggregate sources and documentMatches for master-slave
 * Prioritizes by relevance, deduplicates, and limits size to prevent JSONB issues
 * while preserving the most important information
 */
async function aggregateMasterSlaveSources(
  allChunks: any[],
  llmContextChunkIds: string[],
  responseText: string,
  maxSources: number = 500,
  maxDocumentMatches: number = 200
): Promise<{ sources: any[]; documentMatches: any[] }> {
  // Build all sources first
  const allSources = allChunks.map(chunk => ({
    chunk_id: chunk.chunk_id,
    doc_id: chunk.doc_id,
    original_file_name: chunk.original_file_name,
    s3_url: chunk.s3_url,
    s3_key: chunk.s3_key,
    text: chunk.text || '',
    score: chunk.score || 0,
    page_number: chunk.page_number,
    section_title: chunk.section_title,
    clause_number: chunk.clause_number,
    source_context: chunk.source_context
  }));

  // Prioritize sources: LLM context chunks first, then by score
  const prioritizedSources = allSources.sort((a, b) => {
    const aInContext = llmContextChunkIds.includes(a.chunk_id || '');
    const bInContext = llmContextChunkIds.includes(b.chunk_id || '');

    if (aInContext && !bInContext) return -1;
    if (!aInContext && bInContext) return 1;

    return (b.score || 0) - (a.score || 0);
  });

  // Deduplicate by chunk_id and limit
  const sourceMap = new Map<string, any>();
  for (const source of prioritizedSources) {
    if (source.chunk_id && !sourceMap.has(source.chunk_id)) {
      sourceMap.set(source.chunk_id, source);
      if (sourceMap.size >= maxSources) break;
    }
  }
  const sources = Array.from(sourceMap.values());

  // Build documentMatches with enhanced ranking
  const documentMatches = aggregateDocumentMatches(allChunks, {
    llmContextChunkIds,
    responseText,
    useEnhancedRanking: true
  });

  // Apply semantic fallback verification 
  const { applySemanticFallback } = await import('./helpers/responseHelpers');
  await applySemanticFallback(documentMatches, responseText);

  // Limit documentMatches by relevance tier (keep exact matches and highly relevant)
  const limitedDocumentMatches = (documentMatches as any[])
    .sort((a, b) => {
      // Prioritize by relevance tier
      const tierOrder: Record<string, number> = {
        'exact_match': 0,
        'highly_relevant': 1,
        'relevant': 2,
        'less_relevant': 3
      };
      const aTier = tierOrder[(a as any).relevanceTier || 'less_relevant'] ?? 99;
      const bTier = tierOrder[(b as any).relevanceTier || 'less_relevant'] ?? 99;

      if (aTier !== bTier) return aTier - bTier;
      return ((b as any).bestScore || 0) - ((a as any).bestScore || 0);
    })
    .slice(0, maxDocumentMatches);

  logger.info('✅ Aggregated master-slave sources:', {
    totalChunks: allChunks.length,
    sourcesCount: sources.length,
    documentMatchesCount: limitedDocumentMatches.length,
    llmContextChunks: llmContextChunkIds.length
  });

  return { sources, documentMatches: limitedDocumentMatches };
}

async function generateMasterSlaveResponse(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  options: ResponseOptions
): Promise<ChatResponse> {

  const masterSlaveResult = await processWithMasterSlave(
    userQuery,
    ragContext.chunks,
    querySpec,
    {
      tenantId: options.tenantId,
      maxIterations: 7, // Increased from 3 to 7 for complex queries with large document sets
      chunksPerSlave: 50,
      progressCallback: options.progressCallback // Pass progress callback for master-slave updates
    }
  );

  // ✅ OPTIMIZATION: Extract LLM context chunk IDs from all slave contexts
  const llmContextChunkIds = masterSlaveResult.slaveContexts
    .flatMap(slave => slave.originalChunks.map(chunk => chunk.chunk_id))
    .filter(Boolean) as string[];

  // ✅ OPTIMIZATION: Intelligently aggregate sources and documentMatches
  // This prevents JSONB size issues by prioritizing and limiting before DB save
  const { sources, documentMatches } = await aggregateMasterSlaveSources(
    ragContext.chunks,
    llmContextChunkIds,
    masterSlaveResult.finalResponse,
    500, // Max sources (same as current limit)
    200  // Max documentMatches (same as current limit)
  );

  // ✅ LAYER 3: Master-slave already uses Gemini internally, but use Gemini model name for consistency
  const masterSlaveModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
    ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
    : getDefaultModel();

  return {
    text: masterSlaveResult.finalResponse,
    model: masterSlaveModel,
    sources,
    groupedSources: await buildGroupedSources(ragContext.chunks.filter(c => llmContextChunkIds.includes(c.chunk_id || '')), options.bucket),
    documentMatches,
    llmContextChunkIds,
    usage: {
      // Master-slave doesn't expose token usage in result
      inputTokens: undefined,
      outputTokens: undefined,
      totalTokens: undefined
    }
  };
}

/**
 * Generate response using Recursive Language Model (RLM) architecture
 * RLM scales to 10M+ tokens and uses recursive sub-calls for task decomposition
 */
async function generateRLMResponse(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  options: ResponseOptions
): Promise<ChatResponse> {
  logger.info('🔄 Starting RLM response generation:', {
    chunkCount: ragContext.chunks.length,
    documentCount: ragContext.documents.length,
    estimatedTokens: ragContext.metadata.estimatedTokens
  });

  const rlmResult = await processWithRLM(
    userQuery,
    ragContext.chunks,
    querySpec,
    {
      tenantId: options.tenantId,
      maxIterations: parseInt(process.env.RLM_MAX_ITERATIONS || '30', 10),
      maxSubCalls: parseInt(process.env.RLM_MAX_SUB_CALLS || '100', 10),
      progressCallback: options.progressCallback
    }
  );

  // Build sources from chunks used in RLM execution
  // Falling back to top 50 chunks if none recorded to prevent massive payloads
  const usedChunks = rlmResult.usedChunkIds.length > 0
    ? ragContext.chunks.filter(chunk => rlmResult.usedChunkIds.includes(chunk.chunk_id || ''))
    : ragContext.chunks.slice(0, 50);

  const sources = await buildSources(usedChunks, options.bucket);

  // Use RLM's used chunk IDs or the fallback IDs
  const llmContextChunkIds = usedChunks.map(chunk => chunk.chunk_id).filter(Boolean) as string[];

  // Build document matches
  const documentMatches = aggregateDocumentMatches(ragContext.chunks, {
    llmContextChunkIds,
    responseText: rlmResult.finalAnswer,
    useEnhancedRanking: true
  });

  logger.info('✅ RLM response generation complete:', {
    iterations: rlmResult.totalIterations,
    subCalls: rlmResult.totalSubCalls,
    cost: `$${rlmResult.cost.totalCost.toFixed(4)}`,
    processingTime: `${rlmResult.processingTime}ms`,
    rootModel: rlmResult.rootModel,
    subModel: rlmResult.subModel
  });

  return {
    text: rlmResult.finalAnswer,
    model: rlmResult.rootModel,
    sources,
    groupedSources: await buildGroupedSources(usedChunks, options.bucket),
    documentMatches,
    llmContextChunkIds,
    usage: {
      inputTokens: rlmResult.tokens.rootLLMTokens.input + rlmResult.tokens.subLLMTokens.input,
      outputTokens: rlmResult.tokens.rootLLMTokens.output + rlmResult.tokens.subLLMTokens.output,
      totalTokens: rlmResult.tokens.totalTokens
    }
  };
}

/**
 * Generate response using direct LLM call
 * Uses caching for LLM responses
 * Note: Structured extraction is now handled at the top level in generateResponse()
 */
async function generateDirectResponse(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  options: ResponseOptions
): Promise<ChatResponse> {
  // Check cache for LLM response
  // Use a hash of the context for cache key (context can be large)
  const contextHash = crypto.createHash('md5').update(ragContext.context).digest('hex').substring(0, 16);

  const cacheKey = generateCacheKey('llmresponse', {
    query: userQuery.trim().toLowerCase(), // Normalize query
    intent: querySpec.intent,
    taskType: querySpec.taskType,
    chunkCount: ragContext.chunks.length,
    contextHash, // Use MD5 hash of full context for accurate matching
    model: options.model || getDefaultModel()
  });

  const cachedResponse = await getCachedLLMResponse(cacheKey);
  if (cachedResponse) {
    logger.info('✅ LLM response from cache');
    // Build sources and document matches (not cached, always fresh)
    const sources = await buildSources(ragContext.chunks, options.bucket);

    const llmContextChunkIds = ragContext.chunks
      .map(chunk => chunk.chunk_id)
      .filter(Boolean) as string[];

    // Use enhanced document matching with cached response text
    const documentMatches = aggregateDocumentMatches(ragContext.chunks, {
      llmContextChunkIds,
      responseText: cachedResponse,
      useEnhancedRanking: true
    });

    // ✅ LAYER 3: Use Gemini model name even for cached responses (for consistency)
    const responseModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
      ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
      : (options.model || getDefaultModel());

    return {
      text: cachedResponse,
      model: responseModel,
      sources,
      groupedSources: await buildGroupedSources(ragContext.chunks, options.bucket),
      documentMatches,
      llmContextChunkIds,
      usage: {
        inputTokens: 0, // Cache hit, no tokens used
        outputTokens: 0,
        totalTokens: 0
      }
    };
  }

  // ✅ LAYER 3: Force Gemini for all response generation (when hybrid mode enabled)
  // Layer 1-2 uses AI_TYPE (OpenAI/Claude), Layer 3 always uses Gemini
  let selectedModel: string;

  if (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE) {
    // Force Gemini for Layer 3 (response generation)
    selectedModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    logger.info('✅ Using Gemini for Layer 3 (response generation):', {
      model: selectedModel,
      reason: 'Hybrid mode: Layer 3 always uses Gemini',
      chunkCount: ragContext.chunks.length
    });
  } else {
    selectedModel = options.model || getDefaultModel();
  }

  // ✅ SAFETY: Select chunks based on token limits to prevent exceeding model context window
  // This is critical because DIRECT flow sends all chunks in one request
  // Token estimation can be inaccurate (actual = 1.98x estimated), so we need proactive truncation
  const chunkSelection = selectChunksForLLM(
    ragContext.chunks,
    selectedModel,
    userQuery,
    options.conversationHistory
  );

  if (chunkSelection.truncated) {
    logger.warn('⚠️ DIRECT flow: Chunks truncated to fit within token limits', {
      originalChunks: ragContext.chunks.length,
      selectedChunks: chunkSelection.selectedChunks.length,
      totalTokens: chunkSelection.totalTokens,
      model: selectedModel,
      note: 'Some chunks were excluded to prevent token limit errors'
    });
  } else {
    logger.info('✅ DIRECT flow: All chunks fit within token limits', {
      chunkCount: chunkSelection.selectedChunks.length,
      totalTokens: chunkSelection.totalTokens,
      model: selectedModel
    });
  }

  // ✅ Phase 4: CRAG Gatekeeper (New RAG Pipeline)
  // If enabled and not an exhaustive query, filter out noisy chunks using a single
  // efficient MiniMax call before the final response generation.
  let finalChunksToUse = chunkSelection.selectedChunks;
  let customSystemPrompt: string | undefined;

  if (FEATURE_FLAGS.ENABLE_CRAG_GATEKEEPER && ragContext.markdownContext) {
    try {
      const cragResult = await runCRAGGatekeeper(
        finalChunksToUse,
        userQuery,
        ragContext.markdownContext
      );
      finalChunksToUse = cragResult.verifiedChunks;

      // ✅ Phase 5: Citation-Grounded Root Prompt
      // If chunks were verified by CRAG, use the stricter citation-mandatory prompt
      // to ensure the Root model only speaks from verified evidence.
      customSystemPrompt = getCRAGRootSystemPrompt();

      logger.info('🔍 CRAG Phase 4 & 5 applied:', {
        originalCount: chunkSelection.selectedChunks.length,
        verifiedCount: finalChunksToUse.length,
        usingGroundedPrompt: true
      });
    } catch (error) {
      logger.error('⚠️ CRAG Gatekeeper failed, falling back to all chunks:', error);
    }
  }

  // Build RAG messages with potentially CRAG-filtered chunks
  const ragMessages = buildRagMessages(
    userQuery,
    {
      retrievedContexts: finalChunksToUse.map(chunk => ({
        id: chunk.chunk_id || '', // Map chunk_id to id for RagContext
        chunk_id: chunk.chunk_id,
        doc_id: chunk.doc_id,
        original_file_name: chunk.original_file_name,
        text: chunk.text || '',
        score: chunk.score,
        page_number: chunk.page_number,
        section_title: chunk.section_title,
        s3_url: chunk.s3_url,
        metadata: chunk.metadata
      })),
      // CRITICAL: We pass fullContext ONLY if CRAG did not run.
      // If CRAG ran, we want buildRagMessages to reconstruct context from finalChunksToUse.
      fullContext: customSystemPrompt ? undefined : ragContext.context,
      systemPrompt: customSystemPrompt
    },
    options.conversationHistory,
    querySpec
  );

  // Check if model needs to be switched based on final token count
  if (!(HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)) {
    const modelSelection = selectModelByTokenCount(
      ragMessages,
      selectedModel
    );

    if (modelSelection.switched) {
      selectedModel = modelSelection.model;
      logger.info('🔄 Model switched for large context:', {
        reason: modelSelection.reason,
        newModel: selectedModel
      });
    }
  }

  // Generate response
  const response = await aiService.chat(ragMessages, {
    model: selectedModel,
    temperature: querySpec.retrievalCharacteristics?.temperature ?? 0.7
  });

  // Cache the response (quality validation will be applied in generateResponse)
  await setCachedLLMResponse(cacheKey, response.text);

  // Build sources and document matches (use final set of chunks used for generation)
  const sources = await buildSources(finalChunksToUse, options.bucket);

  // Extract LLM context chunk IDs (from the final set used for generation)
  const llmContextChunkIds = finalChunksToUse
    .map(chunk => chunk.chunk_id)
    .filter(Boolean) as string[];

  // Use enhanced document matching with response text
  const documentMatches = aggregateDocumentMatches(ragContext.chunks, {
    llmContextChunkIds,
    responseText: response.text,
    useEnhancedRanking: true
  });

  return {
    text: response.text,
    model: response.model || selectedModel,
    usage: response.usage,
    sources,
    groupedSources: await buildGroupedSources(finalChunksToUse, options.bucket),
    documentMatches,
    llmContextChunkIds
  };
}

/**
 * Generate response with structured extraction
 * Extracts structured data (invoices, POs, line items) and formats them
 */
async function generateStructuredResponse(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  options: ResponseOptions
): Promise<ChatResponse> {
  logger.info('📊 Starting structured extraction workflow');

  try {
    // Step 1: Extract structured data from chunks
    logger.info('📊 Starting structured extraction:', {
      chunkCount: ragContext.chunks.length,
      documentCount: ragContext.documents.length,
      queryText: querySpec.query_text?.substring(0, 100)
    });

    const structuredData = await extractStructuredDataFromChunks(
      ragContext.chunks,
      querySpec
    );

    logger.info('✅ Structured extraction complete:', {
      lineItems: structuredData.length,
      uniquePOs: new Set(structuredData.map(i => i.poNumber).filter(Boolean)).size,
      uniqueInvoices: new Set(structuredData.map(i => i.invoiceNumber).filter(Boolean)).size,
      chunkCount: ragContext.chunks.length
    });

    // CRITICAL: If no structured data extracted but chunks exist, fall back to direct response
    // This handles cases where extraction fails but documents were found
    if (structuredData.length === 0 && ragContext.chunks.length > 0) {
      logger.warn('⚠️ Structured extraction returned 0 items but chunks exist. Falling back to direct response:', {
        chunkCount: ragContext.chunks.length,
        documentCount: ragContext.documents.length,
        queryText: querySpec.query_text?.substring(0, 100)
      });
      return await generateDirectResponse(userQuery, ragContext, querySpec, options);
    }

    // If no chunks at all, that's a real "no data" case
    if (structuredData.length === 0 && ragContext.chunks.length === 0) {
      logger.warn('⚠️ No chunks retrieved and no structured data extracted; returning no-evidence response.');
      return {
        text: 'No matching documents were found for this query. Please broaden the search or provide additional documents.',
        model: getDefaultModel(),
        sources: [],
        documentMatches: [],
        llmContextChunkIds: [],
        usage: {
          inputTokens: undefined,
          outputTokens: undefined,
          totalTokens: undefined
        },
        processingInfo: {
          pendingCount: 0,
          processingCount: 0
        }
      };
    }

    // Step 2: Format the structured data
    // Use master-slave for large datasets (> 100 items or > 50 chunks)
    const MASTER_SLAVE_FORMATTING_THRESHOLD = 100;
    const MASTER_SLAVE_CHUNK_THRESHOLD = 50;
    const shouldUseMasterSlaveForFormatting =
      structuredData.length > MASTER_SLAVE_FORMATTING_THRESHOLD ||
      ragContext.chunks.length > MASTER_SLAVE_CHUNK_THRESHOLD;

    let formattedResponse: string;

    if (shouldUseMasterSlaveForFormatting) {
      logger.info('📊 Using master-slave for large structured dataset formatting:', {
        lineItems: structuredData.length,
        chunks: ragContext.chunks.length
      });

      // For large structured datasets, format using LLM with the extracted structured data
      // Build a comprehensive prompt with all structured data
      const formattingPrompt = buildStructuredFormattingPrompt(
        userQuery,
        structuredData,
        querySpec
      );

      // ✅ LAYER 3: Force Gemini for structured response formatting
      const selectedModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
        ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
        : (options.model || getDefaultModel());

      logger.info('✅ Using Gemini for Layer 3 (structured response formatting):', {
        model: selectedModel,
        lineItems: structuredData.length
      });

      const response = await aiService.chat([
        {
          role: 'system',
          content: 'You are a helpful assistant that formats structured data clearly and accurately. Use STRUCTURED TEXT FORMAT ONLY - NO TABLES, NO MARKDOWN TABLES, NO ASCII TABLES. Use clear sections, bullet points, and numbered lists to organize information.'
        },
        { role: 'user', content: formattingPrompt }
      ], {
        model: selectedModel,
        temperature: 0.2, // Lower temperature for more consistent formatting
        maxTokens: 8000 // Allow longer responses for large datasets
      });

      formattedResponse = response.text;
    } else {
      // Single LLM call for formatting
      logger.info('📝 Using single LLM call for formatting:', {
        lineItems: structuredData.length,
        chunks: ragContext.chunks.length
      });

      // Build formatting prompt with structured data
      const formattingPrompt = buildStructuredFormattingPrompt(
        userQuery,
        structuredData,
        querySpec
      );

      // ✅ LAYER 3: Force Gemini for structured response formatting
      const selectedModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
        ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
        : (options.model || getDefaultModel());

      logger.info('✅ Using Gemini for Layer 3 (structured response formatting):', {
        model: selectedModel,
        lineItems: structuredData.length
      });

      const response = await aiService.chat([
        { role: 'system', content: 'You are a helpful assistant that formats structured data clearly and accurately.' },
        { role: 'user', content: formattingPrompt }
      ], {
        model: selectedModel,
        temperature: 0.2 // Lower temperature for more consistent formatting
      });

      formattedResponse = response.text;
    }

    // Build sources and document matches
    const sources = await buildSources(ragContext.chunks, options.bucket);

    const llmContextChunkIds = ragContext.chunks
      .map(chunk => chunk.chunk_id)
      .filter(Boolean) as string[];

    // Use enhanced document matching with formatted response
    const documentMatches = aggregateDocumentMatches(ragContext.chunks, {
      llmContextChunkIds,
      responseText: formattedResponse,
      useEnhancedRanking: true
    });

    // ✅ LAYER 3: Use Gemini model name for consistency
    const responseModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
      ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
      : (options.model || getDefaultModel());

    return {
      text: formattedResponse,
      model: responseModel,
      sources,
      documentMatches,
      llmContextChunkIds,
      usage: {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined
      }
    };
  } catch (error) {
    logger.error('❌ Structured extraction failed, falling back to direct response:', error);
    // Fallback to direct response if structured extraction fails
    return await generateDirectResponse(userQuery, ragContext, querySpec, options);
  }
}

/**
 * Build formatting prompt for structured data
 */
function buildStructuredFormattingPrompt(
  userQuery: string,
  structuredData: any[],
  querySpec: QuerySpec
): string {
  if (structuredData.length === 0) {
    return `User Query: ${userQuery}

No structured data was extracted from the documents. Please inform the user that no matching data was found in the available documents.`;
  }

  // Convert structured data to readable format with all available fields
  const dataSummary = structuredData.map((item, index) => {
    const parts: string[] = [];
    if (item.poNumber) parts.push(`PO Number: ${item.poNumber}`);
    if (item.invoiceNumber) parts.push(`Invoice Number: ${item.invoiceNumber}`);
    if (item.partNumber) parts.push(`Part Number: ${item.partNumber}`);
    if (item.quantity !== undefined && item.quantity !== null) parts.push(`Quantity: ${item.quantity}`);
    if (item.amount !== undefined && item.amount !== null) parts.push(`Amount: ${item.amount}`);
    if (item.manufacturer) parts.push(`Manufacturer: ${item.manufacturer}`);
    if (item.deliveryDate) parts.push(`Delivery Date: ${item.deliveryDate}`);
    if (item.specCode) parts.push(`Spec Code: ${item.specCode}`);
    if (item.sourceFileName) parts.push(`Source Document: ${item.sourceFileName}`);
    if (item.sourceDocId) parts.push(`Document ID: ${item.sourceDocId}`);
    return `${index + 1}. ${parts.join(', ')}`;
  }).join('\n');

  // Build comprehensive instructions based on query
  const queryLower = userQuery.toLowerCase();
  const needsAllOccurrences = queryLower.includes('all') || queryLower.includes('every') || queryLower.includes('each occurrence');

  return `User Query: ${userQuery}

Extracted Structured Data (${structuredData.length} items found):
${dataSummary}

CRITICAL INSTRUCTIONS:
1. Format this data according to the user's query requirements
2. ${needsAllOccurrences ? 'Include ALL items - do not summarize or merge. List every single occurrence individually.' : 'Include all relevant items'}
3. ⚠️ IMPORTANT: Use STRUCTURED TEXT FORMAT ONLY - NO TABLES, NO MARKDOWN TABLES, NO ASCII TABLES
4. Present data in a clear, well-organized structured text format with clear sections and bullet points
5. For each item, list all fields in a structured format like:
   - Item 1:
     * Invoice Number: [value]
     * PO Number: [value]
     * Part Number: [value]
     * Quantity: [value]
     * Unit Price: [value]
     * Manufacturer: [value]
     * Source Document: [value]
6. If the query asks for specific fields (invoice numbers, PO numbers, quantities, unit prices, manufacturers), include ALL of them for each item
7. If a field is missing for an item, indicate "Not available" or "N/A" rather than omitting it
8. Group related items together (e.g., by invoice number or PO number) with clear section headers
9. Include source document information so the user can verify the data
10. Be thorough and complete - the user expects comprehensive results
11. Use clear formatting with bullet points, numbered lists, and section headers - but NO tables
12. **CLEAN OUTPUT**: Avoid unnecessary markdown symbols like bolding (** ) or excessive italics. The response should be clean, professional, and easy to read without distracting symbols.
13. **SOURCE BACKING**: Every piece of information MUST be backed by a document. Explicitly state the source (Document Name and Page Number) for every finding so the user can verify the data.

Format the response now in structured text format (NO TABLES):`;
}

/**
 * Build RAG messages helper (wrapper for buildRagMessages)
 * Note: This function is not currently used but kept for potential future use
 */
function buildRAGMessages(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>
): ChatMessage[] {
  return buildRagMessages(
    userQuery,
    {
      retrievedContexts: ragContext.chunks.map(chunk => ({
        id: chunk.chunk_id || '', // Map chunk_id to id for RagContext
        chunk_id: chunk.chunk_id,
        doc_id: chunk.doc_id,
        original_file_name: chunk.original_file_name,
        text: chunk.text || '',
        score: chunk.score,
        page_number: chunk.page_number,
        section_title: chunk.section_title,
        s3_url: chunk.s3_url,
        metadata: chunk.metadata
      })),
      fullContext: ragContext.context
    },
    conversationHistory,
    querySpec
  );
}

/**
 * Select model based on context size
 */
function selectModelByContext(
  estimatedTokens: number,
  currentModel?: string
): string {
  const modelSelection = selectModelByTokenCount(
    [{ content: 'x'.repeat(estimatedTokens) }], // Dummy message for token counting
    currentModel
  );

  return modelSelection.switched
    ? modelSelection.model
    : (currentModel || getDefaultModel());
}

/**
 * ✅ NEW: Validate and enhance response quality
 * Checks if response is too brief and enhances it with more context
 */
async function validateAndEnhanceResponse(
  responseText: string,
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec
): Promise<string> {
  const trimmedResponse = responseText.trim();

  // Check if response is too brief for factual queries
  const isFactualQuery = isFactualQueryType(userQuery, querySpec);
  const isTooBrief = trimmedResponse.length < 100 && isFactualQuery;

  // Check if response lacks context (just a date, name, or single fact)
  const lacksContext = isFactualQuery && (
    /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(trimmedResponse) || // Just a date
    /^[A-Z][a-z]+(\s+[A-Z][a-z]+)*$/.test(trimmedResponse) || // Just a name
    trimmedResponse.split(/[.!?]/).filter(s => s.trim().length > 0).length < 2 // Less than 2 sentences
  );

  if (!isTooBrief && !lacksContext) {
    // Response quality is acceptable
    return responseText;
  }

  logger.info('⚠️ Response quality validation: Response is too brief, enhancing...', {
    originalLength: trimmedResponse.length,
    isFactualQuery,
    isTooBrief,
    lacksContext,
    query: userQuery.substring(0, 100)
  });

  // Enhance the response with more context
  try {
    const enhancementPrompt = `The user asked: "${userQuery}"

I provided this response: "${trimmedResponse}"

However, this response is too brief and lacks context. Please enhance it to be more descriptive and comprehensive while staying accurate to the source documents.

Available context from documents:
${ragContext.chunks.slice(0, 5).map((chunk, idx) =>
      `[Document ${idx + 1}: ${chunk.original_file_name || chunk.doc_id}, Page ${chunk.page_number || 'N/A'}]\n${chunk.text?.substring(0, 300) || ''}`
    ).join('\n\n---\n\n')}

Instructions:
1. Keep the core answer from the original response
2. Add context: what happened, who was involved, where it's documented
3. Include relevant details from the document context above
4. Make it at least 2-3 sentences with supporting context
5. Cite the source document when possible
6. Do NOT make up information - only use what's in the context

Enhanced response:`;

    // ✅ LAYER 3: Use Gemini for response enhancement
    const enhancementModel = (HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_RESPONSE_GENERATION && HYBRID_MODEL_CONFIG.ENABLE_HYBRID_MODE)
      ? (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
      : getDefaultModel();

    const enhancedResponse = await aiService.chat([
      { role: 'user', content: enhancementPrompt }
    ], {
      model: enhancementModel,
      maxTokens: 500,
      temperature: 0.3 // Lower temperature for more focused enhancement
    });

    if (enhancedResponse.text && enhancedResponse.text.trim().length > trimmedResponse.length) {
      logger.info('✅ Response enhanced successfully:', {
        originalLength: trimmedResponse.length,
        enhancedLength: enhancedResponse.text.trim().length
      });
      return enhancedResponse.text;
    }
  } catch (error) {
    logger.warn('⚠️ Failed to enhance response, returning original:', error);
  }

  // Return original if enhancement fails
  return responseText;
}

/**
 * Check if query is a factual query type (when, what, who, where)
 */
function isFactualQueryType(query: string, querySpec: QuerySpec): boolean {
  const queryLower = query.toLowerCase();

  // Check for factual question patterns
  const factualPatterns = [
    /^when\s+(did|does|will|was|is)/i,
    /^what\s+(word|did|does|was|is|are)/i,
    /^who\s+(did|does|was|is)/i,
    /^where\s+(did|does|was|is)/i,
    /^how\s+(did|does|was|is)/i
  ];

  const hasFactualPattern = factualPatterns.some(pattern => pattern.test(query));

  // Check query spec task type for factual queries
  // TaskType includes 'FACT' and 'COMPLEX_FACT' for factual queries
  const isFactualTaskType = querySpec.taskType === 'FACT' ||
    querySpec.taskType === 'COMPLEX_FACT';

  // Also check if needsStructuredOutput is false (indicates factual query)
  const isFactualFromCharacteristics = querySpec.retrievalCharacteristics?.needsStructuredOutput === false;

  return hasFactualPattern || isFactualTaskType || isFactualFromCharacteristics;
}


/**
 * Generate response using REPL-based RLM architecture
 * Uses Python subprocess for code execution, better for analytical queries
 */
async function generateReplRLMResponse(
  userQuery: string,
  ragContext: CleanRAGContext,
  querySpec: QuerySpec,
  options: ResponseOptions
): Promise<ChatResponse> {
  logger.info('🐍 Starting REPL-based RLM response generation:', {
    chunkCount: ragContext.chunks.length,
    documentCount: ragContext.documents.length,
    estimatedTokens: ragContext.metadata.estimatedTokens
  });

  // Import REPL service dynamically to avoid circular dependencies
  const { processWithReplRLM } = await import('./rlmReplService');

  const replResult = await processWithReplRLM(
    userQuery,
    ragContext.chunks,
    querySpec,
    {
      rootModel: process.env.RLM_ROOT_MODEL || 'gemini-3-flash-preview',
      subModel: process.env.RLM_SUB_MODEL || 'gpt-5-nano',
      maxIterations: parseInt(process.env.RLM_MAX_ITERATIONS || '20', 10),
      maxSubCalls: parseInt(process.env.RLM_MAX_SUB_CALLS || '100', 10),
      pythonTimeout: 300000 // 5 minutes
    }
  );

  // Build sources from all chunks (REPL may have filtered internally)
  const sources = await buildSources(ragContext.chunks, options.bucket);

  // Use all chunk IDs as context (REPL determines which to use internally)
  const llmContextChunkIds = ragContext.chunks
    .map(chunk => chunk.chunk_id)
    .filter(Boolean) as string[];

  // Build document matches
  const documentMatches = aggregateDocumentMatches(ragContext.chunks, {
    llmContextChunkIds,
    responseText: replResult.finalAnswer,
    useEnhancedRanking: true
  });

  logger.info('✅ REPL-based RLM response generation complete:', {
    iterations: replResult.iterations,
    subCalls: replResult.subLLMCalls,
    pythonExecutions: replResult.pythonExecutions,
    cost: `$${replResult.cost.totalCost.toFixed(4)}`,
    processingTime: `${replResult.processingTime}ms`
  });

  return {
    text: replResult.finalAnswer,
    model: replResult.metadata.strategy,
    sources,
    documentMatches,
    llmContextChunkIds,
    usage: {
      inputTokens: undefined, // TODO: Track from REPL service
      outputTokens: undefined,
      totalTokens: undefined
    }
  };
}
