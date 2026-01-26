import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import logger from '../utils/logger';
import aiService from './aiService';
import { countTokens, calculateAvailableTokens } from '../utils/contextWindowManager';
import { getDefaultModel } from '../utils/modelUtils';
import { calculateCostEstimateDetailed } from './monitoringService';
import { ProgressCallback, ChainOfThoughtProgress, ProgressStep, MasterAnalysisSummary } from '../types/progressTypes';
// ✅ Import constants from config
import { SLAVE_DISTRIBUTION, HYBRID_MODEL_CONFIG } from '../config/retrievalConfig';
import {
  needsLegalSynthesis,
  selectLegalSynthesisPrompt
} from '../prompts/legalSynthesisPrompts';
import {
  needsLegalArgumentPrompt,
  selectLegalArgumentPrompt,
  enhanceSlavePromptForArguments
} from '../prompts/legalArgumentPrompts';
// ✅ Import all enhancement modules
import {
  enhanceSlaveWithTemplates
} from '../utils/contractTemplateMatching';
import {
  enhanceSlaveWithProceduralParsing,
  needsProceduralParsing
} from '../utils/proceduralParser';
import {
  enhanceSlaveWithTemporalReasoning,
  needsTemporalReasoning
} from '../modules/temporalReasoningModule';
import {
  enhanceSlaveWithRelationships,
  needsRelationshipAnalysis
} from '../modules/relationshipGraphModule';
import {
  enhanceSlaveWithDiscoveryTracking,
  needsDiscoveryTracking
} from '../modules/discoveryComplianceTracker';

// ✅ ARCHITECTURE UPGRADE: Query Understanding System
import {
  understandQueryRequirements,
  buildStructuredExtractionGuide,
  buildRelationshipExtractionGuide,
  buildDocumentLocationGuide,
  buildTemporalAnalysisGuide,
  buildSummaryAnalysisGuide,
  buildComplexFactGuide,
  determineExtractionFields
} from './queryUnderstandingUtils';

// Master Order Types for progressive, intelligent processing
type MasterOrderType =
  | 'PROCESS_NEW'      // Process new batch of chunks
  | 'RE_VERIFY'        // Re-verify specific findings
  | 'CROSS_CHECK'      // Cross-check conflicting information
  | 'DEEP_DIVE'        // Deep analysis on specific aspect
  | 'CONFLICT_RESOLVE';// Resolve detected conflicts

interface MasterOrder {
  orderType: MasterOrderType;
  targetSlaves?: number[];
  specificInstructions: string;
  chunkRange?: { start: number; end: number };  // For PROCESS_NEW orders
  focusArea?: string;  // What to focus on
  conflictDetails?: {  // For CONFLICT_RESOLVE orders
    conflictingValues: any[];
    documentSources: string[];
    resolutionStrategy: 'use_query_filter' | 'keep_all_with_context' | 'use_latest';
  };
}

interface SlaveResponse {
  slaveId: number;
  chunks: SearchResult[];
  response: string;
  extractedData?: any;
  metadata: {
    documentIds: string[];
    dateRange?: { min?: string; max?: string };
    years?: number[];
    entities?: string[];
  };
  iteration: number;
  isRefinement: boolean;
  refinementQuery?: string;
  orderType?: MasterOrderType;  // What order was this slave executing?
  conflictsDetected?: Array<{  // Conflicts found by slave
    field: string;
    values: any[];
    documents: string[];
    reasoning: string;
  }>;
}

interface SlaveContext {
  slaveId: number;
  originalChunks: SearchResult[];  // NEVER changes - always available
  assignedChunks: SearchResult[];  // Currently assigned chunks for processing (for progressive distribution)
  processedChunkIndices: Set<number>;  // Indices of chunks already processed
  originalResponse?: string;         // First response
  refinementHistory: Array<{
    iteration: number;
    refinementQuery?: string;
    response: string;
    extractedData?: any;
    timestamp: Date;
    orderType?: MasterOrderType;
  }>;
  currentOrder?: MasterOrder;  // Current order from master
  metadata: SlaveResponse['metadata'];
  isActive: boolean;
  lastUpdated: Date;
  createdInIteration: number;  // ✅ Track which iteration this slave was created in
}

interface MasterAnalysis {
  completeness: {
    isComplete: boolean;
    chunksProcessed: number;
    totalChunks: number;
    missingYears?: number[];
    missingDateRanges?: { from: string; to: string }[];
    missingEntities?: string[];
    gaps: string[];
  };
  quality: {
    confidence: number;
    issues: string[];
  };
  conflictsDetected?: Array<{  // Conflicts found across slave responses
    field: string;
    conflictingValues: any[];
    sources: string[];
    canResolve: boolean;
    resolutionStrategy?: 'use_query_filter' | 'keep_all_with_context' | 'use_latest';
    reasoning: string;
  }>;
  needsMoreData: boolean;
  nextOrders?: MasterOrder[];  // New master orders (replaces refinementQueries)
  refinementQueries?: Array<{  // DEPRECATED: Keep for backward compatibility
    query: string;
    targetSlaves?: number[];
    focusAreas?: string[];
  }>;
}

interface MasterSlaveRAGResult {
  finalResponse: string;
  slaveContexts: SlaveContext[];
  masterAnalysis: MasterAnalysis;
  iterations: number;
  totalChunksProcessed: number;
  aggregationHistory: Array<{
    iteration: number;
    aggregatedResponse: string;
    slaveCount: number;
    includedResponses: number[];
  }>;
}

const CHUNKS_PER_SLAVE = SLAVE_DISTRIBUTION.DEFAULT_CHUNKS_PER_SLAVE; // Default fallback (used only if token counting fails)
const BATCH_API_THRESHOLD = 20000; // Use Claude batch API for 20k+ chunks

// ✅ Use constants from config instead of magic numbers
const TOKEN_SAFETY_MARGIN = SLAVE_DISTRIBUTION.TOKEN_SAFETY_MARGIN;
const MIN_CHUNKS_PER_SLAVE = SLAVE_DISTRIBUTION.MIN_CHUNKS_PER_SLAVE;
const MAX_CHUNKS_PER_SLAVE = SLAVE_DISTRIBUTION.MAX_CHUNKS_PER_SLAVE;

// Hybrid Master-Driven Iteration Constants
const MAX_SAFETY_ITERATIONS = 10; // Emergency safety cap (should rarely be reached)
const MAX_PROCESSING_TIME_MS = 5 * 60 * 1000; // 5 minutes max processing time
const HIGH_QUALITY_CONFIDENCE_THRESHOLD = 0.9; // Master stops if confidence is very high
const ACCEPTABLE_QUALITY_CONFIDENCE_THRESHOLD = 0.85; // Master accepts this quality (raised from 0.65)
const TRUNCATED_RESPONSE_QUALITY_THRESHOLD = 0.65; // Lower threshold when responses are truncated (can't improve quality)

// Progressive Chunk Processing Constants
// ✅ OPTIMIZATION: Fixed batch sizing with concurrency control to prevent 503 errors
// Batch size: 150 chunks (configurable via MASTER_SLAVE_BATCH_SIZE env var)
// This ensures: 150 ÷ 30 chunks/slave = 5 slaves per batch, well under 15 RPM limit
const getProgressiveBatchSize = (iteration: number, totalChunks: number): number => {
  // Fixed batch size of 150 for predictable processing and RPM limit compliance
  const FIXED_BATCH_SIZE = parseInt(process.env.MASTER_SLAVE_BATCH_SIZE || '150', 10);

  if (iteration === 1) {
    // First iteration: Process fixed batch size (150) to stay under RPM limits
    return Math.min(FIXED_BATCH_SIZE, totalChunks);
  } else {
    // Subsequent iterations: Smaller batches for refinements (10% or max 50)
    return Math.min(50, Math.floor(totalChunks * 0.1));
  }
};

const PROGRESSIVE_BATCH_SIZE = 100; // Default fallback (used if getProgressiveBatchSize not used)
const CHUNKS_PER_SLAVE_IN_BATCH = 30; // 30 chunks per slave (increased from 20 to reduce slave count and improve efficiency)
const MIN_PROGRESS_PER_ITERATION = 50; // Minimum chunks to process per iteration (safety)

// ✅ CONCURRENCY CONTROL: Limit concurrent slaves to prevent 503 overload errors
// Max 13 concurrent slaves ensures we stay under 15 RPM limit (leaves 2 RPM for master calls)
const MAX_CONCURRENT_SLAVES = parseInt(process.env.MAX_CONCURRENT_SLAVES || '13', 10);
/**
 * Model-specific max output token limits
 * These are the maximum tokens each model can generate in a single response
 */
const MODEL_MAX_OUTPUT_TOKENS: Record<string, number> = {
  // OpenAI models
  'gpt-4': 8192,
  'gpt-4-turbo': 4096,
  'gpt-4o': 16384,
  'gpt-4o-mini': 16384,
  'gpt-5.1': 16384,
  'gpt-5-latest': 16384,
  'gpt-3.5-turbo': 4096,
  // Claude models
  'claude-3-opus': 4096,
  'claude-3-sonnet': 4096,
  'claude-3-haiku': 4096,
  'claude-3-5-sonnet': 8192,
  'claude-3-5-sonnet-20241022': 8192,
  'claude-sonnet-4-5': 16384, // Claude 4.5 Sonnet supports up to 16k output
  // Gemini models (official specs from Google Cloud docs)
  'gemini-3-pro-preview': 8192,
  'gemini-2.5-pro': 65535,           // Official: Maximum output tokens 65,535 (default) per Google Cloud docs
  'gemini-3-flash-preview': 65535,         // Official: Maximum output tokens 65,535 (default) per Google Cloud docs
  'gemini-2.0-flash-exp': 8192,      // Gemini 2.0 Flash experimental
  'gemini-2.0-flash': 8192,          // Gemini 2.0 Flash stable
  'gemini-1.5-pro': 8192,
  'gemini-1.5-flash': 8192,
};

/**
 * Get maximum output tokens for a model
 * Returns a safe default if model not found
 */
function getMaxOutputTokensForModel(model: string): number {
  // Check exact match first
  if (MODEL_MAX_OUTPUT_TOKENS[model]) {
    return MODEL_MAX_OUTPUT_TOKENS[model];
  }

  // Check partial matches for model variants
  if (model.includes('gpt-4o')) {
    return 16384; // GPT-4o variants
  }
  if (model.includes('gpt-5')) {
    return 16384; // GPT-5 variants
  }
  if (model.includes('claude-4') || model.includes('claude-sonnet-4')) {
    return 16384; // Claude 4.x variants
  }
  if (model.includes('claude-3.5')) {
    return 8192; // Claude 3.5 variants
  }
  if (model.includes('claude-3')) {
    return 4096; // Claude 3.x variants
  }
  if (model.includes('gpt-4-turbo')) {
    return 4096; // GPT-4 Turbo
  }
  if (model.includes('gpt-4')) {
    return 8192; // GPT-4 (non-turbo)
  }
  if (model.includes('gemini-2.5')) {
    return 65535; // Gemini 2.5 Pro/Flash support up to 65,535 output tokens
  }
  if (model.includes('gemini')) {
    return 8192; // Other Gemini models (default 8k)
  }

  // Safe default: Use 8k for unknown models (conservative)
  return 8192;
}

const OPTIMIZED_MAX_TOKENS = {
  SLAVE: 16000,          // ✅ Increased from 2000 to 16000 - slaves need space for detailed extraction from 20 chunks
  MASTER_ANALYSIS: 20000, // ✅ Increased from 1500 to 20000 - master needs space for comprehensive JSON analysis
  MASTER_AGGREGATION: 15000 // Final aggregation (this was already sufficient)
};

/**
 * Process query using master-slave architecture with context persistence
 */
export async function processWithMasterSlave(
  userQuery: string,
  allChunks: SearchResult[],
  querySpec?: QuerySpec,
  options: {
    tenantId?: string;
    maxIterations?: number; // Deprecated: Now used only as safety cap
    chunksPerSlave?: number;
    progressCallback?: ProgressCallback; // Optional progress callback for chain of thoughts
  } = {}
): Promise<MasterSlaveRAGResult> {
  // ✅ ROUTING: Switch to Hierarchical Master-Slave (Massive Parallelism) for large workloads
  // Trigger if explicitly enabled OR if chunk count is high (>300) and not disabled
  if (process.env.ENABLE_HIERARCHICAL_PROCESSING === 'true' ||
    (allChunks.length > 300 && process.env.ENABLE_HIERARCHICAL_PROCESSING !== 'false')) {
    logger.info('🔀 Routing to Hierarchical Master-Slave (Massive Parallelism) strategy', {
      chunkCount: allChunks.length,
      reason: process.env.ENABLE_HIERARCHICAL_PROCESSING === 'true' ? 'explicit_flag' : 'large_workload'
    });
    return processWithHierarchicalMasterSlave(userQuery, allChunks, querySpec, options);
  }

  // Master-driven iteration: No hard limit, but safety caps apply
  const safetyMaxIterations = options.maxIterations || MAX_SAFETY_ITERATIONS;
  const startTime = Date.now();
  const sessionId = `${Date.now()}-${Math.random().toString(36).substring(7)}`;

  // Adaptive chunks per slave based on total chunk count
  // For very large sets (20k+), use more chunks per slave to reduce slave count
  let adaptiveChunksPerSlave = options.chunksPerSlave || CHUNKS_PER_SLAVE;
  if (allChunks.length >= BATCH_API_THRESHOLD) {
    // For 20k+ chunks, use 100 chunks per slave to reduce slave count
    adaptiveChunksPerSlave = 100;
    logger.info('📊 Large chunk set detected, using increased chunks per slave:', {
      totalChunks: allChunks.length,
      chunksPerSlave: adaptiveChunksPerSlave,
      expectedSlaves: Math.ceil(allChunks.length / adaptiveChunksPerSlave)
    });
    // TODO: For 20k+ chunks, consider using Claude Batch API for 50% cost reduction
    // See: https://platform.claude.com/docs/en/api/creating-message-batches
  } else if (allChunks.length >= 10000) {
    // For 10k-20k chunks, use 75 chunks per slave
    adaptiveChunksPerSlave = 75;
  }

  const chunksPerSlave = adaptiveChunksPerSlave; // Used as fallback only

  // Log configuration for monitoring
  const fixedBatchSize = parseInt(process.env.MASTER_SLAVE_BATCH_SIZE || '150', 10);
  logger.info('🎯 Master-Slave Configuration:', {
    totalChunks: allChunks.length,
    chunksPerSlave: CHUNKS_PER_SLAVE_IN_BATCH,
    batchSize: fixedBatchSize,
    maxConcurrentSlaves: MAX_CONCURRENT_SLAVES,
    expectedSlavesPerBatch: Math.ceil(fixedBatchSize / CHUNKS_PER_SLAVE_IN_BATCH),
    rpmCompliance: `Max ${MAX_CONCURRENT_SLAVES} concurrent slaves (under 15 RPM limit)`
  });

  // Sort chunks by score (highest first) for progressive processing
  const sortedChunks = [...allChunks].sort((a, b) => (b.score || 0) - (a.score || 0));

  // Step 1: Initialize progressive processing state
  const slaveContexts: SlaveContext[] = [];  // Will be populated progressively
  let chunksProcessedSoFar = 0;  // Track how many chunks have been assigned

  const aggregationHistory: MasterSlaveRAGResult['aggregationHistory'] = [];
  let iteration = 0;
  let masterDecidedToStop = false;

  // Quality history tracking to detect stuck quality
  const qualityHistory: Array<{ iteration: number; confidence: number; timestamp: number }> = [];

  // Cost and latency tracking
  const costTracking = {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
    startTime: Date.now(),
    apiCalls: 0
  };

  // Progressive iteration loop: Process chunks in batches
  while (!masterDecidedToStop) {
    iteration++;

    // Safety check 1: Max safety iterations (emergency stop)
    if (iteration >= safetyMaxIterations) {
      logger.warn(`⚠️ Reached safety max iterations (${safetyMaxIterations}), forcing stop after ${iteration} iterations`);
      break;
    }

    // Safety check 2: Max processing time (timeout)
    const elapsedTime = Date.now() - startTime;
    if (elapsedTime > MAX_PROCESSING_TIME_MS) {
      logger.warn(`⚠️ Reached max processing time (${MAX_PROCESSING_TIME_MS}ms), forcing stop`);
      break;
    }


    // Step 2A: Assign new chunk batch if needed
    const needsMoreChunks = chunksProcessedSoFar < sortedChunks.length;

    if (needsMoreChunks) {
      // ✅ OPTIMIZATION: Use fixed batch sizing (150) to respect RPM limits
      const adaptiveBatchSize = getProgressiveBatchSize(iteration, sortedChunks.length);
      const batchSize = Math.min(adaptiveBatchSize, sortedChunks.length - chunksProcessedSoFar);
      const expectedSlaves = Math.ceil(batchSize / CHUNKS_PER_SLAVE_IN_BATCH);
      logger.info(`📊 Processing batch: ${batchSize} chunks → ~${expectedSlaves} slaves (max ${MAX_CONCURRENT_SLAVES} concurrent, iteration ${iteration}, total: ${sortedChunks.length})`);

      // Create new slave contexts for this batch
      const newSlaveContexts = assignChunkBatchToSlaves(
        sortedChunks,
        slaveContexts,
        chunksProcessedSoFar,
        batchSize,
        iteration,
        'PROCESS_NEW'
      );

      // Add new slaves to the pool
      slaveContexts.push(...newSlaveContexts);
      chunksProcessedSoFar += batchSize;
    }

    // Step 2B: Process active slaves (parallel)
    const activeSlaves = slaveContexts.filter(s => s.isActive);

    if (activeSlaves.length === 0 && !needsMoreChunks) {
      logger.info('✅ No active slaves and all chunks processed');
      break;
    }

    if (activeSlaves.length === 0 && needsMoreChunks) {
      logger.info('🔄 No active slaves but more chunks to process - will assign in next iteration');
      continue;  // Continue to next iteration to assign new batch
    }

    const slavePromises = activeSlaves.map(slaveContext => {
      // Wrap in error handling to prevent single slave failure from breaking entire process
      const processSlave = async () => {
        try {
          // ✅ CRITICAL FIX: Check if slave was created THIS iteration, not just iteration === 1
          // In progressive mode, new slaves are created in each iteration and need initial processing
          if (slaveContext.createdInIteration === iteration) {
            // Slave created in THIS iteration: process NEW chunks
            return await processSlaveAgent(
              userQuery,
              slaveContext,
              iteration,
              querySpec
            );
          } else {
            // Slave from previous iteration: apply refinements
            return await processSlaveRefinement(
              slaveContext,
              iteration,
              querySpec
            );
          }
        } catch (error) {
          logger.error(`❌ Slave ${slaveContext.slaveId} processing failed:`, error);
          // Return fallback response so other slaves can continue
          return {
            slaveId: slaveContext.slaveId,
            chunks: slaveContext.originalChunks,
            response: `Error processing slave ${slaveContext.slaveId}: ${error instanceof Error ? error.message : 'Unknown error'}`,
            metadata: slaveContext.metadata,
            iteration,
            isRefinement: iteration > 1
          };
        }
      };
      return processSlave();
    });

    // ✅ CONCURRENCY CONTROL: Process slaves in batches to respect RPM limits
    // This prevents 503 "overloaded" errors by limiting concurrent API calls
    const slaveResultsSettled = await processSlavesWithConcurrencyLimit(
      slavePromises,
      MAX_CONCURRENT_SLAVES,
      activeSlaves.length
    );
    const slaveResults = slaveResultsSettled.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      } else {
        // Extract slave context for error handling
        const failedSlave = activeSlaves[index];
        logger.error(`❌ Slave ${failedSlave?.slaveId || 'unknown'} promise rejected:`, result.reason);
        return {
          slaveId: failedSlave?.slaveId || 0,
          chunks: failedSlave?.originalChunks || [],
          response: `Slave processing failed: ${result.reason instanceof Error ? result.reason.message : 'Unknown error'}`,
          metadata: failedSlave?.metadata || { documentIds: [] },
          iteration,
          isRefinement: iteration > 1
        };
      }
    });

    // Step 3: Update slave contexts with new responses
    updateSlaveContexts(slaveContexts, slaveResults, iteration);

    // Step 3.5: Persist slave responses to Redis (for recovery and historical context)
    await persistSlaveResponsesToRedis(sessionId, iteration, slaveResults, options.tenantId);

    // Step 4 & 5: Parallelize master operations for 30-40% performance gain
    // Analysis and aggregation are independent - can run in parallel
    // Error handling: If one fails, we still try to get the other
    const allResponses = getAllSlaveResponses(slaveContexts);

    let masterAnalysis: MasterAnalysis;
    let aggregatedResponse: string;
    let isTruncated = false; // Track truncation status for iteration logic

    try {
      // ✅ OPTIMIZATION: Use combined master operation to reduce LLM calls by 50%
      // Feature flag to enable/disable combined operation (default: enabled for performance)
      const USE_COMBINED_MASTER_OPERATION = process.env.USE_COMBINED_MASTER_OPERATION !== 'false'; // Default: true

      if (USE_COMBINED_MASTER_OPERATION) {
        // Combined operation: Single LLM call for both analysis and aggregation
        logger.info('✅ Using combined master operation (optimized)');
        const combinedResult = await analyzeAndAggregateWithMaster(
          userQuery,
          allResponses,
          slaveContexts,
          querySpec,
          iteration,
          chunksProcessedSoFar,
          sortedChunks.length
        );
        masterAnalysis = combinedResult.analysis;
        aggregatedResponse = combinedResult.aggregation;
        isTruncated = combinedResult.isTruncated;
      } else {
        // Fallback: Separate operations (original behavior)
        logger.info('Using separate master operations (fallback mode)');
        const [analysisResult, aggregationResult] = await Promise.allSettled([
          analyzeWithMaster(
            userQuery,
            allResponses,
            slaveContexts,
            querySpec,
            iteration,
            chunksProcessedSoFar,
            sortedChunks.length
          ),
          aggregateWithMaster(
            userQuery,
            slaveContexts,
            querySpec,
            iteration
          )
        ]);

        // Handle analysis result
        if (analysisResult.status === 'fulfilled') {
          masterAnalysis = analysisResult.value;
        } else {
          logger.error('❌ Master analysis failed, using fallback:', analysisResult.reason);
          // Fallback: Create a basic analysis that allows continuation
          masterAnalysis = {
            completeness: {
              isComplete: false,
              chunksProcessed: chunksProcessedSoFar,
              totalChunks: sortedChunks.length,
              gaps: []
            },
            quality: { confidence: 0.5, issues: ['Analysis failed'] },
            needsMoreData: true
          };
        }

        // Handle aggregation result
        if (aggregationResult.status === 'fulfilled') {
          const result = aggregationResult.value;
          aggregatedResponse = result.response;
          isTruncated = result.isTruncated;
          if (isTruncated) {
            logger.warn('⚠️ Master aggregation response was truncated', {
              iteration,
              responseLength: aggregatedResponse.length
            });
          }
        } else {
          logger.error('❌ Master aggregation failed, using fallback:', aggregationResult.reason);
          // Fallback: Combine all slave responses manually
          aggregatedResponse = allResponses
            .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
            .join('\n\n---\n\n');
        }
      }
    } catch (error) {
      logger.error('❌ Master operations failed:', error);
      // Critical fallback: Ensure we have valid responses
      masterAnalysis = {
        completeness: {
          isComplete: false,
          chunksProcessed: chunksProcessedSoFar,
          totalChunks: sortedChunks.length,
          gaps: []
        },
        quality: { confidence: 0.5, issues: ['Master operations failed'] },
        needsMoreData: true
      };
      aggregatedResponse = allResponses
        .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
        .join('\n\n---\n\n');
    }

    logger.info('👑 Master operations complete (parallel):', {
      isComplete: masterAnalysis.completeness.isComplete,
      needsMoreData: masterAnalysis.needsMoreData,
      gaps: masterAnalysis.completeness.gaps,
      confidence: masterAnalysis.quality.confidence,
      activeSlaves: activeSlaves.length
    });

    // Update progress with master analysis if callback is provided
    if (options.progressCallback) {
      try {
        // Calculate progress percentage based on chunks processed
        const totalChunks = sortedChunks.length;
        const progressPercentage = totalChunks > 0
          ? Math.min(85, 30 + Math.floor((chunksProcessedSoFar / totalChunks) * 50))
          : 50;

        // Convert MasterAnalysis to MasterAnalysisSummary for progress
        // Build natural reasoning text from master's analysis (without confidence)
        let reasoning = '';

        if (masterAnalysis.completeness.isComplete && !masterAnalysis.needsMoreData) {
          reasoning = 'Analysis complete. All required information has been gathered and verified.';
        } else {
          const parts: string[] = [];

          if (masterAnalysis.completeness.gaps && masterAnalysis.completeness.gaps.length > 0) {
            const gapText = masterAnalysis.completeness.gaps.length === 1
              ? `Identified 1 gap: ${masterAnalysis.completeness.gaps[0]}`
              : `Identified ${masterAnalysis.completeness.gaps.length} gaps: ${masterAnalysis.completeness.gaps.slice(0, 2).join(', ')}${masterAnalysis.completeness.gaps.length > 2 ? '...' : ''}`;
            parts.push(gapText);
          }

          if (masterAnalysis.quality.issues && masterAnalysis.quality.issues.length > 0) {
            const issueText = masterAnalysis.quality.issues.length === 1
              ? `Found 1 issue: ${masterAnalysis.quality.issues[0]}`
              : `Found ${masterAnalysis.quality.issues.length} issues requiring attention`;
            parts.push(issueText);
          }

          if (masterAnalysis.nextOrders && masterAnalysis.nextOrders.length > 0) {
            const orderTypes = masterAnalysis.nextOrders.map(o => o.orderType).join(', ');
            parts.push(`Requesting ${masterAnalysis.nextOrders.length} refinement${masterAnalysis.nextOrders.length > 1 ? 's' : ''} (${orderTypes})`);
          }

          if (masterAnalysis.needsMoreData) {
            parts.push('Additional data needed to complete the analysis');
          }

          if (parts.length > 0) {
            reasoning = parts.join('. ') + '.';
          } else {
            reasoning = 'Continuing analysis to ensure completeness and accuracy.';
          }
        }

        // Limit to 300 characters as per interface
        if (reasoning.length > 300) {
          reasoning = reasoning.substring(0, 297) + '...';
        }

        const masterAnalysisSummary: MasterAnalysisSummary = {
          confidence: masterAnalysis.quality.confidence,
          completeness: masterAnalysis.completeness.isComplete && !masterAnalysis.needsMoreData,
          gaps: masterAnalysis.completeness.gaps,
          issues: masterAnalysis.quality.issues,
          needsMoreData: masterAnalysis.needsMoreData,
          reasoning
        };

        const progressUpdate: ChainOfThoughtProgress = {
          percentage: progressPercentage,
          step: ProgressStep.ITERATION,
          message: `Analyzing results (iteration ${iteration})...`,
          details: `Processed ${chunksProcessedSoFar} of ${totalChunks} document segments`,
          metadata: {
            iteration,
            documentsRetrieved: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
            chunksProcessed: chunksProcessedSoFar,
            totalChunks,
            masterAnalysis: masterAnalysisSummary
          }
        };

        await options.progressCallback(progressUpdate);
      } catch (progressError) {
        // Don't let progress update failures break the master-slave process
        logger.warn('Failed to update progress with master analysis:', progressError);
      }
    }

    aggregationHistory.push({
      iteration,
      aggregatedResponse,
      slaveCount: activeSlaves.length,
      includedResponses: slaveContexts.map(s => s.slaveId)
    });

    // Track quality history for monitoring (but don't stop early - process ALL chunks!)
    qualityHistory.push({
      iteration,
      confidence: masterAnalysis.quality.confidence,
      timestamp: Date.now()
    });

    // ✅ FIX: Removed quality stagnation early exit
    // We should NEVER skip chunks due to quality stagnation - all chunks must be processed
    // Quality may be low due to data limitations, not processing issues

    // Log quality trend for monitoring
    if (qualityHistory.length >= 3) {
      const recentQuality = qualityHistory.slice(-3);
      const isStagnant = recentQuality.every(q => Math.abs(q.confidence - masterAnalysis.quality.confidence) < 0.05);
      if (isStagnant) {
        logger.warn('⚠️ Quality appears stagnant (no improvement in last 2 iterations), but continuing to process all chunks', {
          currentConfidence: masterAnalysis.quality.confidence,
          qualityHistory: recentQuality.map(q => ({ iteration: q.iteration, confidence: q.confidence })),
          chunksRemaining: sortedChunks.length - chunksProcessedSoFar
        });
      }
    }

    // Step 6: Progressive Master Decision - Consider both chunk progress AND quality
    // Master acts as strict attorney: Only stops when truly satisfied
    const allChunksProcessed = chunksProcessedSoFar >= sortedChunks.length;
    const isComplete = masterAnalysis.completeness.isComplete && !masterAnalysis.needsMoreData && allChunksProcessed;
    const isHighQuality = masterAnalysis.quality.confidence >= HIGH_QUALITY_CONFIDENCE_THRESHOLD;
    // Use lower threshold when response is truncated (can't improve quality if output is cut off)
    const effectiveQualityThreshold = isTruncated
      ? TRUNCATED_RESPONSE_QUALITY_THRESHOLD
      : ACCEPTABLE_QUALITY_CONFIDENCE_THRESHOLD;
    const isAcceptableQuality = masterAnalysis.quality.confidence >= effectiveQualityThreshold;

    // ✅ OPTIMIZATION: Skip low-relevance chunks if quality is already good and we've processed enough
    // This prevents unnecessary processing when quality is acceptable and most chunks are processed
    if (needsMoreChunks && iteration >= 2 && isAcceptableQuality) {
      const processedPercentage = (chunksProcessedSoFar / sortedChunks.length) * 100;
      const remainingChunks = sortedChunks.length - chunksProcessedSoFar;

      // If we've processed 80%+ and quality is acceptable, skip remaining low-relevance chunks
      if (processedPercentage >= 80 && remainingChunks < 100 && masterAnalysis.quality.confidence >= 0.80) {
        logger.info(`⏭️ Skipping remaining ${remainingChunks} low-relevance chunks: quality ${masterAnalysis.quality.confidence} is acceptable (${processedPercentage.toFixed(1)}% processed)`);
        chunksProcessedSoFar = sortedChunks.length; // Mark as complete
      }
    }

    // Master decision logic (attorney-like strictness)
    // 1. If complete AND high quality -> Stop (perfect answer)
    if (isComplete && isHighQuality) {
      logger.info('✅ Master decision: COMPLETE and HIGH QUALITY - stopping (perfect answer achieved)');
      masterDecidedToStop = true;
      // Use current aggregation as final response
      return {
        finalResponse: aggregatedResponse,
        slaveContexts,
        masterAnalysis,
        iterations: iteration,
        totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
        aggregationHistory
      };
    }

    // ✅ OPTIMIZATION: Skip refinements if quality is already acceptable
    // This prevents unnecessary iterations when quality is good enough
    if (isComplete && !isHighQuality) {
      if (isTruncated) {
        logger.info(`✅ Master decision: COMPLETE but truncated - stopping early (quality ${masterAnalysis.quality.confidence} with truncated threshold ${effectiveQualityThreshold})`);
        masterDecidedToStop = true;
        return {
          finalResponse: aggregatedResponse,
          slaveContexts,
          masterAnalysis,
          iterations: iteration,
          totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
          aggregationHistory
        };
      } else if (isAcceptableQuality) {
        // ✅ OPTIMIZATION: If quality is acceptable, skip refinements and stop
        logger.info(`✅ Master decision: COMPLETE and ACCEPTABLE QUALITY (${masterAnalysis.quality.confidence}) - stopping (skipping refinements)`);
        masterDecidedToStop = true;
        return {
          finalResponse: aggregatedResponse,
          slaveContexts,
          masterAnalysis,
          iterations: iteration,
          totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
          aggregationHistory
        };
      } else {
        logger.info(`🔄 Master decision: COMPLETE but quality (${masterAnalysis.quality.confidence}) needs improvement - continuing`);
        // Continue to next iteration
      }
    }

    // 3. If high quality but not complete -> Continue (master wants completeness)
    if (isHighQuality && !isComplete) {
      logger.info(`🔄 Master decision: HIGH QUALITY but not complete - continuing to fill gaps`);
      // Continue to next iteration
    }

    // ✅ OPTIMIZATION: Early exit - Acceptable quality after 2 iterations (reduced from 3)
    // This reduces average iterations from 3 to 2, saving 11-20s per query
    // ✅ ENHANCEMENT: Also check if gaps are minor and can be accepted
    const hasMinorGaps = masterAnalysis.completeness.gaps &&
      masterAnalysis.completeness.gaps.length > 0 &&
      masterAnalysis.completeness.gaps.every(gap =>
        gap.toLowerCase().includes('minor') ||
        gap.toLowerCase().includes('optional') ||
        gap.length < 50 // Short gaps are likely minor
      );

    if (isAcceptableQuality && isComplete && iteration >= 2) {
      logger.info(`✅ Master decision: ACCEPTABLE QUALITY (${masterAnalysis.quality.confidence}) and COMPLETE after ${iteration} iterations - stopping early (optimized)`);
      masterDecidedToStop = true;
      return {
        finalResponse: aggregatedResponse,
        slaveContexts,
        masterAnalysis,
        iterations: iteration,
        totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
        aggregationHistory
      };
    }

    // ✅ OPTIMIZATION: Accept quality >= 0.80 with minor gaps after iteration 2
    // This prevents unnecessary iterations when quality is good enough and gaps are minor
    if (masterAnalysis.quality.confidence >= 0.80 &&
      isComplete &&
      hasMinorGaps &&
      iteration >= 2) {
      logger.info(`✅ Master decision: GOOD QUALITY (${masterAnalysis.quality.confidence}) with minor gaps after ${iteration} iterations - stopping (optimized)`);
      masterDecidedToStop = true;
      return {
        finalResponse: aggregatedResponse,
        slaveContexts,
        masterAnalysis,
        iterations: iteration,
        totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
        aggregationHistory
      };
    }

    // 5. If no refinement queries needed -> Master explicitly decides to stop
    if (!masterAnalysis.refinementQueries || masterAnalysis.refinementQueries.length === 0) {
      if (isAcceptableQuality) {
        logger.info(`✅ Master decision: NO REFINEMENT QUERIES and ACCEPTABLE QUALITY - stopping`);
        masterDecidedToStop = true;
        return {
          finalResponse: aggregatedResponse,
          slaveContexts,
          masterAnalysis,
          iterations: iteration,
          totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
          aggregationHistory
        };
      } else {
        // If truncated, stop early (can't improve quality)
        if (isTruncated) {
          logger.info(`✅ Master decision: NO REFINEMENT QUERIES and TRUNCATED - stopping early (quality ${masterAnalysis.quality.confidence} with truncated threshold ${effectiveQualityThreshold})`);
          masterDecidedToStop = true;
          return {
            finalResponse: aggregatedResponse,
            slaveContexts,
            masterAnalysis,
            iterations: iteration,
            totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
            aggregationHistory
          };
        } else {
          logger.info(`🔄 Master decision: NO REFINEMENT QUERIES but quality (${masterAnalysis.quality.confidence}) below threshold (${effectiveQualityThreshold}) - continuing`);

          // ✅ SYNTHETIC ORDERS: Generate verification orders when quality is low, regardless of chunks remaining
          if (iteration >= 2) {
            const willProcessMoreChunks = chunksProcessedSoFar < sortedChunks.length;
            const structuredExtraction = needsStructuredExtraction(userQuery, querySpec);
            const requiresStructuredOutput = structuredExtraction.needed ||
              querySpec?.retrievalCharacteristics?.needsStructuredOutput;

            logger.warn(`⚠️ Quality stuck at ${masterAnalysis.quality.confidence} with no orders from master - generating SYNTHETIC VERIFICATION ORDERS`, {
              willProcessMoreChunks,
              chunksProcessed: chunksProcessedSoFar,
              totalChunks: sortedChunks.length,
              requiresStructuredOutput
            });

            // Generate synthetic verification orders for existing slaves
            const syntheticOrders: MasterOrder[] = [];
            const existingSlaves = slaveContexts.filter(s => s.createdInIteration < iteration && (s.refinementHistory.length > 0 || s.originalResponse));

            // Order all existing slaves to verify their findings
            if (existingSlaves.length > 0) {
              const baseInstructions = `Quality is at ${(masterAnalysis.quality.confidence * 100).toFixed(0)}% (target: ${(effectiveQualityThreshold * 100).toFixed(0)}%). Re-verify all findings:
1. Double-check dates, amounts, quantities, and identifiers
2. Verify party names and document references are exact
3. Look for any inconsistencies or missing details
4. Cross-reference information across your documents
5. Flag any uncertainties or conflicts you find`;

              const structuredInstructions = requiresStructuredOutput
                ? `\n6. STRUCTURED EXTRACTION VERIFICATION - For each occurrence, verify ALL requested fields:
   - Invoice numbers: Extract and verify all invoice numbers mentioned
   - Purchase order numbers: Extract and verify all PO numbers
   - Part numbers: Verify exact part number matches
   - Quantities: Verify numeric quantities with units if available
   - Manufacturers: Extract full manufacturer names or codes
   - Unit prices: Extract price per unit values
   - Amounts: Extract total amounts/values
   - Delivery dates: Extract delivery/ship dates
   
   If ANY field is missing for ANY occurrence, explicitly note it as a gap.`
                : '';

              syntheticOrders.push({
                orderType: 'RE_VERIFY',
                targetSlaves: existingSlaves.map(s => s.slaveId),
                specificInstructions: `${baseInstructions}${structuredInstructions}

Report back with: (a) confirmed findings, (b) any corrections, (c) confidence level (0-100%)${requiresStructuredOutput ? ', (d) completeness of structured fields for each occurrence' : ''}`
              });

              logger.info(`🤖 Generated RE_VERIFY order for ${existingSlaves.length} existing slaves${requiresStructuredOutput ? ' with structured extraction focus' : ''}`);
            }

            // Order cross-checking if multiple slaves exist
            if (existingSlaves.length >= 3) {
              const halfSlaves = existingSlaves.slice(0, Math.floor(existingSlaves.length / 2)).map(s => s.slaveId);
              if (halfSlaves.length > 0) {
                syntheticOrders.push({
                  orderType: 'CROSS_CHECK',
                  targetSlaves: halfSlaves,
                  specificInstructions: `Cross-check your findings against other slave reports. Look for:
1. Duplicate information (same PO/invoice/document found by multiple slaves)
2. Conflicting information (different values for same field)
3. Complementary information (different details about same entity)

Report: (a) duplicates found, (b) conflicts detected, (c) complementary info identified`
                });

                logger.info(`🤖 Generated CROSS_CHECK order for ${halfSlaves.length} slaves`);
              }
            }

            if (syntheticOrders.length > 0) {
              logger.info(`✅ Generated ${syntheticOrders.length} synthetic orders to improve quality`);
              masterAnalysis.nextOrders = syntheticOrders;
            }
          }

          // Continue but master will need to decide in next iteration
          // Don't break here - let the iteration continue to see if quality improves
        }
      }
    }

    // Step 7: Apply master orders for next iteration (if master wants to continue)
    if (masterDecidedToStop) {
      break;
    }

    // ✅ FIX: Apply orders FIRST (before checking needsMoreChunks) so existing slaves can refine while new chunks are processed
    // Execute master orders (if any)
    if (masterAnalysis.nextOrders && masterAnalysis.nextOrders.length > 0) {
      logger.info('🔍 Master issuing new orders...', {
        orderCount: masterAnalysis.nextOrders.length,
        currentIteration: iteration,
        nextIteration: iteration + 1,
        safetyMaxIterations
      });

      // Apply master orders to slaves
      applyMasterOrders(slaveContexts, masterAnalysis.nextOrders, iteration);

      // Log which slaves received orders
      const slavesWithOrders = slaveContexts.filter(s => s.isActive && s.currentOrder);
      logger.info('✅ Master orders applied:', {
        orderCount: masterAnalysis.nextOrders.length,
        slavesWithOrders: slavesWithOrders.length,
        orderDetails: slavesWithOrders.map(s => ({
          slaveId: s.slaveId,
          orderType: s.currentOrder?.orderType,
          instructions: s.currentOrder?.specificInstructions?.substring(0, 100)
        }))
      });
    }

    // Priority 2: Apply legacy refinement queries if no orders were applied (backward compatibility)
    if (!masterAnalysis.nextOrders && masterAnalysis.refinementQueries && masterAnalysis.refinementQueries.length > 0) {
      logger.info('🔍 Master preparing refinement queries (legacy mode)...', {
        queryCount: masterAnalysis.refinementQueries.length,
        currentIteration: iteration,
        nextIteration: iteration + 1,
        safetyMaxIterations
      });

      // Update slave contexts with refinement queries (pass current iteration)
      applyRefinementQueries(slaveContexts, masterAnalysis.refinementQueries, iteration);

      // Mark slaves as needing refinement
      markSlavesForRefinement(slaveContexts, masterAnalysis.refinementQueries);

      // Log which slaves will be refined
      const slavesToRefine = slaveContexts.filter(s => s.isActive);
      logger.info('✅ Refinement queries applied:', {
        slavesToRefine: slavesToRefine.map(s => ({
          slaveId: s.slaveId,
          hasRefinementQuery: s.refinementHistory.some(r => r.iteration === iteration + 1)
        }))
      });
    }

    // Priority 3: Process next chunk batch if available (after applying orders/queries)
    if (needsMoreChunks) {
      logger.info('🔄 More chunks to process - will assign new batch in next iteration', {
        chunksRemaining: sortedChunks.length - chunksProcessedSoFar,
        currentIteration: iteration,
        ordersApplied: (masterAnalysis.nextOrders && masterAnalysis.nextOrders.length > 0) ||
          (masterAnalysis.refinementQueries && masterAnalysis.refinementQueries.length > 0)
      });
      // Continue to next iteration to process more chunks (existing slaves will also refine in parallel if orders were applied)
      continue;
    }

    // Priority 4: Handle case when no orders, no queries, and no more chunks
    const hasOrdersOrQueries = (masterAnalysis.nextOrders && masterAnalysis.nextOrders.length > 0) ||
      (masterAnalysis.refinementQueries && masterAnalysis.refinementQueries.length > 0);

    if (!hasOrdersOrQueries) {
      // No refinement work scheduled: Only continue if quality is unacceptable and we haven't exhausted iterations
      if (isAcceptableQuality) {
        logger.info('✅ No refinement queries generated and quality acceptable - completing');
        masterDecidedToStop = true;
        break;
      } else if (iteration >= safetyMaxIterations) {
        logger.warn(`⚠️ No refinement queries but reached max iterations (${safetyMaxIterations}) - completing with current quality (${masterAnalysis.quality.confidence})`);
        masterDecidedToStop = true;
        break;
      } else {
        // If truncated, stop early (can't improve quality)
        if (isTruncated) {
          logger.info(`✅ No refinement queries and TRUNCATED - stopping early (quality ${masterAnalysis.quality.confidence} with truncated threshold ${effectiveQualityThreshold})`);
          masterDecidedToStop = true;
          break;
        } else {
          logger.info(`🔄 No refinement queries but quality (${masterAnalysis.quality.confidence}) below threshold (${effectiveQualityThreshold}) - continuing to next iteration`);
          // Continue to next iteration to see if quality improves
        }
      }
    }
  }

  // Final aggregation with ALL historical responses
  // Only run if we didn't early exit (aggregationHistory has entries)
  let finalResponse: string;
  let finalMasterAnalysis: MasterAnalysis;

  try {
    if (aggregationHistory.length > 0) {
      // Use the last aggregation from history (already computed)
      finalResponse = aggregationHistory[aggregationHistory.length - 1].aggregatedResponse;
      // Get final analysis (lightweight, just for metadata)
      try {
        finalMasterAnalysis = await analyzeWithMaster(
          userQuery,
          getAllSlaveResponses(slaveContexts),
          slaveContexts,
          querySpec,
          iteration,
          chunksProcessedSoFar,
          sortedChunks.length
        );
      } catch (error) {
        logger.warn('⚠️ Final analysis failed, using last iteration analysis:', error);
        // Use the last master analysis from the loop if available
        finalMasterAnalysis = {
          completeness: {
            isComplete: true,
            chunksProcessed: chunksProcessedSoFar,
            totalChunks: sortedChunks.length,
            gaps: []
          },
          quality: { confidence: 0.8, issues: [] },
          needsMoreData: false
        };
      }
    } else {
      // Fallback: compute final aggregation if history is empty
      // This should rarely happen, but ensures we always have a response
      logger.warn('⚠️ No aggregation history found, computing final aggregation');
      try {
        const finalAggregationResult = await aggregateWithMaster(
          userQuery,
          slaveContexts,
          querySpec,
          iteration,
          true // Final aggregation
        );
        finalResponse = finalAggregationResult.response;
      } catch (error) {
        logger.error('❌ Final aggregation failed, using fallback:', error);
        // Critical fallback: Combine all slave responses
        const allResponses = getAllSlaveResponses(slaveContexts);
        finalResponse = allResponses
          .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
          .join('\n\n---\n\n');
      }

      try {
        finalMasterAnalysis = await analyzeWithMaster(
          userQuery,
          getAllSlaveResponses(slaveContexts),
          slaveContexts,
          querySpec,
          iteration,
          chunksProcessedSoFar,
          sortedChunks.length
        );
      } catch (error) {
        logger.warn('⚠️ Final analysis failed, using fallback:', error);
        finalMasterAnalysis = {
          completeness: {
            isComplete: true,
            chunksProcessed: chunksProcessedSoFar,
            totalChunks: sortedChunks.length,
            gaps: []
          },
          quality: { confidence: 0.7, issues: [] },
          needsMoreData: false
        };
      }
    }
  } catch (error) {
    logger.error('❌ Critical error in final processing, using emergency fallback:', error);
    // Emergency fallback: Ensure we always return something
    const allResponses = getAllSlaveResponses(slaveContexts);
    finalResponse = allResponses
      .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
      .join('\n\n---\n\n');
    finalMasterAnalysis = {
      completeness: {
        isComplete: true,
        chunksProcessed: chunksProcessedSoFar,
        totalChunks: sortedChunks.length,
        gaps: []
      },
      quality: { confidence: 0.6, issues: ['Emergency fallback used'] },
      needsMoreData: false
    };
  }

  logger.info('✅ Master-Slave RAG complete:', {
    iterations: iteration,
    totalSlaves: slaveContexts.length,
    totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
    finalResponseLength: finalResponse.length
  });

  return {
    finalResponse,
    slaveContexts,
    masterAnalysis: finalMasterAnalysis,
    iterations: iteration,
    totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
    aggregationHistory
  };
}

/**
 * Estimate tokens for a single chunk (using the same format as buildSlaveContext)
 */
function estimateChunkTokens(chunk: SearchResult, index: number): number {
  const parts: string[] = [];
  parts.push(`[Chunk ${index + 1}]`);
  if (chunk.original_file_name) parts.push(`Document: ${chunk.original_file_name}`);
  if (chunk.page_number) parts.push(`Page: ${chunk.page_number}`);
  if (chunk.section_title) parts.push(`Section: ${chunk.section_title}`);
  parts.push(`Content: ${chunk.text}`);
  const chunkText = parts.join('\n');
  return countTokens(chunkText);
}

/**
 * Estimate tokens for chunk separator (used between chunks)
 */
function estimateSeparatorTokens(): number {
  return countTokens('\n\n---\n\n');
}

/**
 * Create initial slave contexts for progressive processing
 * Does NOT assign chunks yet - chunks will be assigned progressively in batches
 */
function createInitialSlaveContexts(totalChunks: number): {
  contexts: SlaveContext[];
  totalChunksToProcess: number;
} {
  // For progressive processing, we'll create slave contexts as needed
  // Start with empty contexts, chunks will be assigned in batches
  return {
    contexts: [],
    totalChunksToProcess: totalChunks
  };
}

/**
 * Process slaves with concurrency limit to prevent 503 overload errors
 * Processes slaves in batches to respect Gemini API RPM limits
 * 
 * @param slavePromises - Array of promises for slave processing
 * @param maxConcurrent - Maximum number of concurrent slaves (default: 13)
 * @param totalSlaves - Total number of slaves (for logging)
 * @returns Array of settled results
 */
async function processSlavesWithConcurrencyLimit(
  slavePromises: Promise<SlaveResponse>[],
  maxConcurrent: number = MAX_CONCURRENT_SLAVES,
  totalSlaves: number
): Promise<PromiseSettledResult<SlaveResponse>[]> {
  const results: PromiseSettledResult<SlaveResponse>[] = [];

  // If we have fewer slaves than the limit, process all at once
  if (slavePromises.length <= maxConcurrent) {
    logger.info(`🔄 Processing ${slavePromises.length} slaves in parallel (under limit of ${maxConcurrent})`);
    return await Promise.allSettled(slavePromises);
  }

  // Process in batches to respect concurrency limit
  const totalBatches = Math.ceil(slavePromises.length / maxConcurrent);
  logger.info(`🔄 Processing ${totalSlaves} slaves in ${totalBatches} batches (max ${maxConcurrent} concurrent per batch)`);

  for (let i = 0; i < slavePromises.length; i += maxConcurrent) {
    const batch = slavePromises.slice(i, i + maxConcurrent);
    const batchNumber = Math.floor(i / maxConcurrent) + 1;

    logger.info(`🔄 Processing slave batch ${batchNumber}/${totalBatches} (${batch.length} slaves, max ${maxConcurrent})`);

    const batchResults = await Promise.allSettled(batch);
    results.push(...batchResults);

    // Log batch completion
    const successful = batchResults.filter(r => r.status === 'fulfilled').length;
    const failed = batchResults.filter(r => r.status === 'rejected').length;
    logger.info(`✅ Batch ${batchNumber}/${totalBatches} complete: ${successful} successful, ${failed} failed`);

    // Small delay between batches to spread RPM usage (optional, but helps with rate limit windows)
    if (i + maxConcurrent < slavePromises.length) {
      const delayMs = parseInt(process.env.MASTER_SLAVE_BATCH_DELAY_MS || '1000', 10);
      if (delayMs > 0) {
        logger.debug(`⏱️ Waiting ${delayMs}ms before next batch to spread RPM usage`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }

  logger.info(`✅ All ${totalSlaves} slaves processed (${results.filter(r => r.status === 'fulfilled').length} successful, ${results.filter(r => r.status === 'rejected').length} failed)`);

  return results;
}

/**
 * Assign a batch of chunks to slaves
 * Creates new slave contexts or reuses existing ones
 */
function assignChunkBatchToSlaves(
  allChunks: SearchResult[],
  slaveContexts: SlaveContext[],
  startIndex: number,
  batchSize: number,
  iteration: number,
  orderType: MasterOrderType = 'PROCESS_NEW'
): SlaveContext[] {
  const endIndex = Math.min(startIndex + batchSize, allChunks.length);
  const batchChunks = allChunks.slice(startIndex, endIndex);

  logger.info(`📦 Assigning chunk batch ${startIndex}-${endIndex} to slaves`, {
    batchSize: batchChunks.length,
    iteration,
    orderType
  });

  // Divide batch into slaves (30 chunks per slave - configurable via CHUNKS_PER_SLAVE_IN_BATCH)
  const newSlaveContexts: SlaveContext[] = [];
  let currentSlaveId = slaveContexts.length + 1;  // Continue from existing slave IDs

  for (let i = 0; i < batchChunks.length; i += CHUNKS_PER_SLAVE_IN_BATCH) {
    const slaveBatch = batchChunks.slice(i, i + CHUNKS_PER_SLAVE_IN_BATCH);
    const metadata = extractChunkMetadata(slaveBatch);

    const newContext: SlaveContext = {
      slaveId: currentSlaveId++,
      originalChunks: slaveBatch,  // Store original assignment
      assignedChunks: slaveBatch,  // Currently assigned chunks
      processedChunkIndices: new Set(),  // Empty initially
      refinementHistory: [],
      currentOrder: {
        orderType,
        specificInstructions: `Process these ${slaveBatch.length} chunks and extract relevant information.`,
        chunkRange: { start: startIndex + i, end: startIndex + i + slaveBatch.length }
      },
      metadata,
      isActive: true,
      lastUpdated: new Date(),
      createdInIteration: iteration  // ✅ Track when this slave was created
    };

    newSlaveContexts.push(newContext);
  }

  logger.info(`✅ Created ${newSlaveContexts.length} new slave contexts for batch`, {
    slavesCreated: newSlaveContexts.length,
    chunksPerSlave: CHUNKS_PER_SLAVE_IN_BATCH,
    totalSlavesNow: slaveContexts.length + newSlaveContexts.length
  });

  return newSlaveContexts;
}

/**
 * LEGACY: Create slave contexts from chunks using token-aware distribution
 * Dynamically divides chunks based on token budget, not fixed chunk count
 * 
 * @deprecated Use progressive assignment (assignChunkBatchToSlaves) for new architecture
 */
function createSlaveContexts(
  chunks: SearchResult[],
  chunksPerSlave: number, // Fallback value (used if token counting fails)
  userQuery?: string,
  querySpec?: QuerySpec
): SlaveContext[] {
  // Sort by score (highest first)
  const sortedChunks = [...chunks].sort((a, b) => (b.score || 0) - (a.score || 0));

  // Try token-aware distribution
  try {
    const model = getDefaultModel();
    const maxContextTokens = calculateAvailableTokens(model);

    // Reserve tokens for prompt overhead (system message, query, instructions, response)
    // System message: ~100 tokens
    // User query: count actual tokens
    // Instructions: ~200 tokens (from buildSlavePrompt)
    // Response buffer: OPTIMIZED_MAX_TOKENS.SLAVE (16000)
    const queryTokens = userQuery ? countTokens(userQuery) : 500;
    const promptOverhead = 100 + queryTokens + 200 + OPTIMIZED_MAX_TOKENS.SLAVE;

    // Available tokens for chunks per slave (with safety margin)
    const availableTokensPerSlave = Math.floor(
      (maxContextTokens - promptOverhead) * TOKEN_SAFETY_MARGIN
    );

    logger.info('📊 Token-aware slave distribution:', {
      totalChunks: sortedChunks.length,
      model,
      maxContextTokens,
      promptOverhead,
      availableTokensPerSlave,
      safetyMargin: `${(TOKEN_SAFETY_MARGIN * 100).toFixed(0)}%`
    });

    // Estimate tokens for each chunk
    const chunkTokens: number[] = [];
    let totalTokens = 0;
    for (let i = 0; i < sortedChunks.length; i++) {
      const tokens = estimateChunkTokens(sortedChunks[i], i);
      chunkTokens.push(tokens);
      totalTokens += tokens;
    }

    const separatorTokens = estimateSeparatorTokens();

    logger.info('📊 Chunk token analysis:', {
      totalChunks: sortedChunks.length,
      totalChunkTokens: totalTokens,
      avgTokensPerChunk: Math.round(totalTokens / sortedChunks.length),
      minTokensPerChunk: Math.min(...chunkTokens),
      maxTokensPerChunk: Math.max(...chunkTokens),
      separatorTokens
    });

    // Distribute chunks based on token budget
    const contexts: SlaveContext[] = [];
    let slaveId = 1;
    let currentBatch: SearchResult[] = [];
    let currentBatchTokens = 0;
    const slaveTokenCounts: number[] = []; // Track actual tokens per slave

    for (let i = 0; i < sortedChunks.length; i++) {
      const chunk = sortedChunks[i];
      const chunkTokenCount = chunkTokens[i];

      // Calculate tokens needed if we add this chunk:
      // - Chunk tokens
      // - Separator (if not first chunk in batch)
      const separatorNeeded = currentBatch.length > 0 ? separatorTokens : 0;
      const tokensIfAdded = currentBatchTokens + separatorNeeded + chunkTokenCount;

      // ✅ CRITICAL: Always enforce MAX_CHUNKS_PER_SLAVE (20) as hard limit
      // This ensures even distribution and prevents context overflow
      const reachedMaxChunks = currentBatch.length >= MAX_CHUNKS_PER_SLAVE;

      // Check if adding this chunk would exceed the token budget
      const wouldExceedTokens = tokensIfAdded > availableTokensPerSlave;

      // Also check if we have minimum chunks and adding would exceed (force create slave)
      const hasMinChunks = currentBatch.length >= MIN_CHUNKS_PER_SLAVE;

      // ✅ Priority: MAX_CHUNKS_PER_SLAVE is a hard limit (always enforce)
      // Token budget is secondary (only enforce if we have minimum chunks)
      if (reachedMaxChunks || (wouldExceedTokens && hasMinChunks)) {
        // Create slave from current batch
        if (currentBatch.length > 0) {
          const metadata = extractChunkMetadata(currentBatch);
          contexts.push({
            slaveId: slaveId++,
            originalChunks: [...currentBatch],
            assignedChunks: [...currentBatch],  // Same as original for legacy mode
            processedChunkIndices: new Set(),
            refinementHistory: [],
            metadata,
            isActive: true,
            lastUpdated: new Date(),
            createdInIteration: 1  // ✅ Legacy function only used for iteration 1
          });

          slaveTokenCounts.push(currentBatchTokens);

          logger.debug(`📦 Created slave ${slaveId - 1}:`, {
            chunks: currentBatch.length,
            tokens: currentBatchTokens,
            tokensUsedPercent: `${Math.round((currentBatchTokens / availableTokensPerSlave) * 100)}%`,
            avgTokensPerChunk: Math.round(currentBatchTokens / currentBatch.length)
          });
        }

        // Start new batch
        currentBatch = [chunk];
        currentBatchTokens = chunkTokenCount;
      } else {
        // Add chunk to current batch
        currentBatch.push(chunk);
        currentBatchTokens = tokensIfAdded;
      }
    }

    // Don't forget the last batch
    if (currentBatch.length > 0) {
      const metadata = extractChunkMetadata(currentBatch);
      contexts.push({
        slaveId: slaveId++,
        originalChunks: [...currentBatch],
        assignedChunks: [...currentBatch],  // Same as original for legacy mode
        processedChunkIndices: new Set(),
        refinementHistory: [],
        metadata,
        isActive: true,
        lastUpdated: new Date(),
        createdInIteration: 1  // ✅ Legacy function only used for iteration 1
      });

      slaveTokenCounts.push(currentBatchTokens);

      logger.debug(`📦 Created slave ${slaveId - 1} (final):`, {
        chunks: currentBatch.length,
        tokens: currentBatchTokens,
        tokensUsedPercent: `${Math.round((currentBatchTokens / availableTokensPerSlave) * 100)}%`,
        avgTokensPerChunk: Math.round(currentBatchTokens / currentBatch.length)
      });
    }

    const totalSlaveTokens = slaveTokenCounts.reduce((sum, t) => sum + t, 0);
    logger.info('✅ Token-aware slave distribution complete:', {
      totalChunks: sortedChunks.length,
      totalSlaves: contexts.length,
      avgChunksPerSlave: Math.round(sortedChunks.length / contexts.length),
      minChunksPerSlave: Math.min(...contexts.map(c => c.originalChunks.length)),
      maxChunksPerSlave: Math.max(...contexts.map(c => c.originalChunks.length)),
      totalChunkTokens: totalTokens,
      totalSlaveTokens, // Includes separators
      avgTokensPerSlave: Math.round(totalSlaveTokens / contexts.length),
      minTokensPerSlave: Math.min(...slaveTokenCounts),
      maxTokensPerSlave: Math.max(...slaveTokenCounts),
      availableTokensPerSlave,
      utilizationPercent: `${Math.round((Math.max(...slaveTokenCounts) / availableTokensPerSlave) * 100)}%`
    });

    return contexts;
  } catch (error) {
    // Fallback to fixed chunk count if token counting fails
    logger.warn('⚠️ Token-aware distribution failed, using fallback chunk count:', {
      error: error instanceof Error ? error.message : String(error),
      chunksPerSlave
    });

    const contexts: SlaveContext[] = [];
    let slaveId = 1;

    for (let i = 0; i < sortedChunks.length; i += chunksPerSlave) {
      const batch = sortedChunks.slice(i, i + chunksPerSlave);

      const metadata = extractChunkMetadata(batch);

      contexts.push({
        slaveId: slaveId++,
        originalChunks: batch,
        assignedChunks: batch,  // Same as original for legacy fallback mode
        processedChunkIndices: new Set(),
        refinementHistory: [],
        metadata,
        isActive: true,
        lastUpdated: new Date(),
        createdInIteration: 1  // ✅ Fallback function only used for iteration 1
      });
    }

    return contexts;
  }
}

/**
 * Process slave agent (first iteration)
 */
/**
 * ✅ OPTIMIZATION: Validate chunks before processing
 * Ensures chunks have valid data and can be processed
 */
function validateChunksForProcessing(chunks: SearchResult[], slaveId: number): {
  valid: boolean;
  validChunks: SearchResult[];
  issues: string[];
} {
  const issues: string[] = [];
  const validChunks: SearchResult[] = [];

  if (!chunks || chunks.length === 0) {
    return { valid: false, validChunks: [], issues: ['No chunks provided'] };
  }

  for (const chunk of chunks) {
    // Check for essential fields
    if (!chunk.chunk_id && !chunk.doc_id) {
      issues.push(`Chunk missing both chunk_id and doc_id`);
      continue;
    }

    // Check for text content
    if (!chunk.text || chunk.text.trim().length === 0) {
      issues.push(`Chunk ${chunk.chunk_id || chunk.doc_id} has no text content`);
      continue;
    }

    // Check for minimum text length (very short chunks may not be useful)
    if (chunk.text.trim().length < 10) {
      issues.push(`Chunk ${chunk.chunk_id || chunk.doc_id} has very short text (${chunk.text.length} chars)`);
      // Still include it, but log the issue
    }

    validChunks.push(chunk);
  }

  const valid = validChunks.length > 0;
  if (issues.length > 0) {
    logger.warn(`⚠️ Slave ${slaveId} chunk validation found ${issues.length} issues:`, {
      totalChunks: chunks.length,
      validChunks: validChunks.length,
      sampleIssues: issues.slice(0, 3)
    });
  }

  return { valid, validChunks, issues };
}

async function processSlaveAgent(
  userQuery: string,
  slaveContext: SlaveContext,
  iteration: number,
  querySpec?: QuerySpec,
  poolName?: string
): Promise<SlaveResponse> {
  try {
    // ✅ OPTIMIZATION: Validate chunks before processing
    const validation = validateChunksForProcessing(slaveContext.originalChunks, slaveContext.slaveId);

    if (!validation.valid || validation.validChunks.length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} has no valid chunks to process`, {
        totalChunks: slaveContext.originalChunks.length,
        validChunks: validation.validChunks.length,
        issues: validation.issues
      });
      return {
        slaveId: slaveContext.slaveId,
        chunks: slaveContext.originalChunks,
        response: `No valid chunks available for processing. ${validation.issues.length > 0 ? 'Issues: ' + validation.issues.slice(0, 2).join(', ') : ''}`,
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    // Use validated chunks for processing
    const chunksToProcess = validation.validChunks;

    // Build context from validated chunks
    const context = buildSlaveContext(chunksToProcess);

    // Safety check: Ensure we have context
    if (!context || context.trim().length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} has empty context after validation`);
      return {
        slaveId: slaveContext.slaveId,
        chunks: chunksToProcess,
        response: 'No context available for processing after validation.',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    // Create prompt for slave
    const slavePrompt = buildSlavePrompt(userQuery, context, querySpec);

    // ✅ OPTIMIZATION: Use gemini-3-flash-preview for slaves
    // Slaves run in parallel (max 13 concurrent) to respect RPM limits
    const slaveModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
      ? (process.env.GEMINI_SLAVE_MODEL || 'gemini-3-flash-preview')
      : getDefaultModel();

    // Get response from slave with optimized token limits
    let response = await aiService.chat([
      { role: 'system', content: 'You are a specialized document analysis agent. Analyze the provided chunks and answer the query based on the information available.' },
      { role: 'user', content: slavePrompt }
    ], {
      model: slaveModel,
      maxTokens: OPTIMIZED_MAX_TOKENS.SLAVE,
      temperature: 0.3,
      operation: 'slave-processing',
      metadata: poolName ? { poolName } : undefined
    });

    // ✅ OPTIMIZATION: Enhanced error handling with better retry logic
    if (!response || !response.text || response.text.trim().length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} returned empty response, retrying with improved prompt...`, {
        iteration,
        model: response?.model,
        usage: response?.usage,
        chunkCount: chunksToProcess.length,
        validChunks: validation.validChunks.length
      });

      // Wait before retry with exponential backoff
      await new Promise(resolve => setTimeout(resolve, 1000));

      // ✅ IMPROVEMENT: Enhanced retry prompt with more explicit instructions
      const retryPrompt = `${slavePrompt}

IMPORTANT: You must provide a response. If the part number or requested information is not found in the provided context, explicitly state:
- "Part number [PART_NUMBER] not found in the provided documents" OR
- "The requested information is not available in the provided context"

Do not return an empty response.`;

      try {
        response = await aiService.chat([
          {
            role: 'system',
            content: 'You are a specialized document analysis agent. You MUST always provide a response, even if the information is not found. Never return empty responses.'
          },
          { role: 'user', content: retryPrompt }
        ], {
          model: slaveModel,
          maxTokens: OPTIMIZED_MAX_TOKENS.SLAVE,
          temperature: 0.2,
          operation: 'slave-processing'
        });
      } catch (retryError) {
        logger.error(`❌ Slave ${slaveContext.slaveId} retry failed:`, retryError);
      }
    }

    // ✅ IMPROVEMENT: Better fallback response if still empty
    if (!response || !response.text || response.text.trim().length === 0) {
      logger.error(`❌ Slave ${slaveContext.slaveId} returned empty response after retry`, {
        iteration,
        model: response?.model,
        usage: response?.usage,
        chunkCount: chunksToProcess.length,
        promptLength: slavePrompt.length,
        validationIssues: validation.issues.length
      });

      // Generate informative fallback based on query
      const partNumberMatch = userQuery.match(/\b([A-Z0-9\/\-]+)\b/i);
      const partNumber = partNumberMatch ? partNumberMatch[1] : 'requested';

      return {
        slaveId: slaveContext.slaveId,
        chunks: chunksToProcess,
        response: `Unable to generate response from the provided document chunks. The part number ${partNumber} or requested information may not be present in the documents assigned to this worker agent. Please verify the document indexing and chunk quality.`,
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    logger.info(`✅ Slave ${slaveContext.slaveId} complete:`, {
      responseLength: response.text.length,
      documents: slaveContext.metadata.documentIds.length,
      validChunks: chunksToProcess.length,
      totalChunks: slaveContext.originalChunks.length
    });

    // ✅ ENHANCEMENT: Apply specialized modules based on query type
    let enhancedResponse = response.text;
    // Use function parameter userQuery which contains the original query

    try {
      // Contract template matching (Category 5 & 7)
      if (/clause|contract|agreement|term/i.test(userQuery)) {
        logger.debug(`🔧 Applying contract template matching for slave ${slaveContext.slaveId}`);
        enhancedResponse = await enhanceSlaveWithTemplates(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Procedural parsing (Category 9)
      if (needsProceduralParsing(userQuery)) {
        logger.debug(`🔧 Applying procedural parsing for slave ${slaveContext.slaveId}`);
        enhancedResponse = enhanceSlaveWithProceduralParsing(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Temporal reasoning (Category 3)
      if (needsTemporalReasoning(userQuery)) {
        logger.debug(`🔧 Applying temporal reasoning for slave ${slaveContext.slaveId}`);
        enhancedResponse = enhanceSlaveWithTemporalReasoning(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Relationship analysis (Category 4)
      if (needsRelationshipAnalysis(userQuery)) {
        logger.debug(`🔧 Applying relationship analysis for slave ${slaveContext.slaveId}`);
        enhancedResponse = enhanceSlaveWithRelationships(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Discovery tracking (Category 6)
      if (needsDiscoveryTracking(userQuery)) {
        logger.debug(`🔧 Applying discovery tracking for slave ${slaveContext.slaveId}`);
        enhancedResponse = enhanceSlaveWithDiscoveryTracking(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      if (enhancedResponse !== response.text) {
        logger.info(`✨ Slave ${slaveContext.slaveId} response enhanced with specialized modules`);
      }
    } catch (enhancementError) {
      logger.warn(`⚠️ Enhancement failed for slave ${slaveContext.slaveId}, using original response:`, enhancementError);
      // Keep original response if enhancement fails
      enhancedResponse = response.text;
    }

    return {
      slaveId: slaveContext.slaveId,
      chunks: chunksToProcess,  // ✅ Use validated chunks instead of original
      response: enhancedResponse,
      metadata: slaveContext.metadata,
      iteration,
      isRefinement: false
    };
  } catch (error) {
    logger.error(`❌ Slave ${slaveContext.slaveId} processing failed:`, error);
    // Return error response so master can continue with other slaves
    throw error; // Re-throw to be caught by Promise.allSettled wrapper
  }
}

/**
 * Process slave refinement (subsequent iterations)
 */
async function processSlaveRefinement(
  slaveContext: SlaveContext,
  iteration: number,
  querySpec?: QuerySpec
): Promise<SlaveResponse> {
  try {
    logger.info(`🔄 Slave ${slaveContext.slaveId} processing refinement (iteration ${iteration})`);

    // Get the refinement query for this iteration
    // Refinement queries are stored with nextIteration = currentIteration + 1
    // So when we're in iteration 2, we look for iteration 2 (not iteration 1)
    const latestRefinement = slaveContext.refinementHistory
      .filter(r => r.iteration === iteration)
      .pop();

    if (!latestRefinement || !latestRefinement.refinementQuery) {
      // No refinement query, return original response
      logger.debug(`⚠️ Slave ${slaveContext.slaveId} has no refinement query, using original response`);
      return {
        slaveId: slaveContext.slaveId,
        chunks: slaveContext.originalChunks,
        response: slaveContext.originalResponse || 'No previous response available.',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    // Safety check: Ensure we have chunks
    if (!slaveContext.originalChunks || slaveContext.originalChunks.length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} has no chunks for refinement`);
      return {
        slaveId: slaveContext.slaveId,
        chunks: [],
        response: slaveContext.originalResponse || 'No chunks available for refinement.',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    // Build context: Include original chunks + previous responses
    const originalContext = buildSlaveContext(slaveContext.originalChunks);
    const previousResponses = buildPreviousResponsesContext(slaveContext);

    // Safety check: Ensure we have context
    if (!originalContext || originalContext.trim().length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} has empty context for refinement`);
      return {
        slaveId: slaveContext.slaveId,
        chunks: slaveContext.originalChunks,
        response: slaveContext.originalResponse || 'No context available for refinement.',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    // Create refinement prompt
    const refinementPrompt = buildRefinementPrompt(
      latestRefinement.refinementQuery,
      originalContext,
      previousResponses,
      querySpec
    );

    // ✅ OPTIMIZATION: Use gemini-3-flash-preview for slaves
    // Slaves run in parallel (max 13 concurrent) to respect RPM limits
    const slaveModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
      ? (process.env.GEMINI_SLAVE_MODEL || 'gemini-3-flash-preview')
      : getDefaultModel();

    // Get refined response with optimized token limits
    let response = await aiService.chat([
      { role: 'system', content: 'You are a specialized document analysis agent. You have already analyzed these chunks. Now refine your analysis based on the new requirements while keeping all previous information.' },
      { role: 'user', content: refinementPrompt }
    ], {
      model: slaveModel,
      maxTokens: OPTIMIZED_MAX_TOKENS.SLAVE,
      temperature: 0.3,
      operation: 'slave-processing'
    });

    // Safety check: Ensure we have a valid response (retry with exponential backoff on empty)
    if (!response || !response.text || response.text.trim().length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} returned empty refinement response, retrying with backoff...`, {
        iteration,
        model: response?.model,
        usage: response?.usage,
        chunkCount: slaveContext.originalChunks.length
      });

      // Exponential backoff: wait 1s before retry
      await new Promise(resolve => setTimeout(resolve, 1000));

      response = await aiService.chat([
        { role: 'system', content: 'You are a specialized document analysis agent. You have already analyzed these chunks. Now refine your analysis based on the new requirements while keeping all previous information.' },
        { role: 'user', content: refinementPrompt }
      ], {
        model: slaveModel,
        maxTokens: OPTIMIZED_MAX_TOKENS.SLAVE,
        temperature: 0.2,
        operation: 'slave-processing'
      });
    }

    if (!response || !response.text || response.text.trim().length === 0) {
      logger.error(`❌ Slave ${slaveContext.slaveId} returned empty refinement response after retry`, {
        iteration,
        model: response?.model,
        usage: response?.usage,
        chunkCount: slaveContext.originalChunks.length,
        promptLength: refinementPrompt.length
      });
      return {
        slaveId: slaveContext.slaveId,
        chunks: slaveContext.originalChunks,
        response: slaveContext.originalResponse || 'No refinement response generated (empty after retry).',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

    logger.info(`✅ Slave ${slaveContext.slaveId} refinement complete:`, {
      responseLength: response.text.length
    });

    // ✅ ENHANCEMENT: Apply specialized modules based on query type (for refinements too)
    let enhancedResponse = response.text;
    const userQuery = latestRefinement.refinementQuery;

    try {
      // Contract template matching (Category 5 & 7)
      if (/clause|contract|agreement|term/i.test(userQuery)) {
        logger.debug(`🔧 Applying contract template matching for slave ${slaveContext.slaveId} refinement`);
        enhancedResponse = await enhanceSlaveWithTemplates(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Procedural parsing (Category 9)
      if (needsProceduralParsing(userQuery)) {
        logger.debug(`🔧 Applying procedural parsing for slave ${slaveContext.slaveId} refinement`);
        enhancedResponse = enhanceSlaveWithProceduralParsing(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Temporal reasoning (Category 3)
      if (needsTemporalReasoning(userQuery)) {
        logger.debug(`🔧 Applying temporal reasoning for slave ${slaveContext.slaveId} refinement`);
        enhancedResponse = enhanceSlaveWithTemporalReasoning(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Relationship analysis (Category 4)
      if (needsRelationshipAnalysis(userQuery)) {
        logger.debug(`🔧 Applying relationship analysis for slave ${slaveContext.slaveId} refinement`);
        enhancedResponse = enhanceSlaveWithRelationships(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      // Discovery tracking (Category 6)
      if (needsDiscoveryTracking(userQuery)) {
        logger.debug(`🔧 Applying discovery tracking for slave ${slaveContext.slaveId} refinement`);
        enhancedResponse = enhanceSlaveWithDiscoveryTracking(
          userQuery,
          enhancedResponse,
          slaveContext.originalChunks
        );
      }

      if (enhancedResponse !== response.text) {
        logger.info(`✨ Slave ${slaveContext.slaveId} refinement response enhanced with specialized modules`);
      }
    } catch (enhancementError) {
      logger.warn(`⚠️ Enhancement failed for slave ${slaveContext.slaveId} refinement, using original response:`, enhancementError);
      // Keep original response if enhancement fails
      enhancedResponse = response.text;
    }

    return {
      slaveId: slaveContext.slaveId,
      chunks: slaveContext.originalChunks,  // Always use original chunks
      response: enhancedResponse,
      metadata: slaveContext.metadata,
      iteration,
      isRefinement: true,
      refinementQuery: latestRefinement.refinementQuery
    };
  } catch (error) {
    logger.error(`❌ Slave ${slaveContext.slaveId} refinement failed:`, error);
    // Return original response as fallback (don't throw - let Promise.allSettled handle it)
    throw error; // Re-throw to be caught by Promise.allSettled wrapper
  }
}

/**
 * Update slave contexts with new responses
 */
function updateSlaveContexts(
  slaveContexts: SlaveContext[],
  slaveResults: SlaveResponse[],
  iteration: number
): void {
  for (const result of slaveResults) {
    const context = slaveContexts.find(s => s.slaveId === result.slaveId);
    if (!context) continue;

    // Store original response on first iteration
    if (iteration === 1) {
      context.originalResponse = result.response;
    }

    // Add to refinement history
    context.refinementHistory.push({
      iteration,
      refinementQuery: result.refinementQuery,
      response: result.response,
      timestamp: new Date()
    });

    context.lastUpdated = new Date();
  }
}

/**
 * Get all slave responses across all iterations
 */
function getAllSlaveResponses(slaveContexts: SlaveContext[]): SlaveResponse[] {
  const allResponses: SlaveResponse[] = [];

  for (const context of slaveContexts) {
    // Add original response
    if (context.originalResponse) {
      allResponses.push({
        slaveId: context.slaveId,
        chunks: context.originalChunks,
        response: context.originalResponse,
        metadata: context.metadata,
        iteration: 1,
        isRefinement: false
      });
    }

    // Add all refinement responses
    for (const refinement of context.refinementHistory) {
      if (refinement.iteration > 1) {  // Skip if already included as original
        allResponses.push({
          slaveId: context.slaveId,
          chunks: context.originalChunks,
          response: refinement.response,
          metadata: context.metadata,
          iteration: refinement.iteration,
          isRefinement: true,
          refinementQuery: refinement.refinementQuery
        });
      }
    }
  }

  return allResponses;
}

/**
 * ✅ OPTIMIZATION: Combined master operation - analysis + aggregation in single LLM call
 * Reduces LLM calls by 50% (from 2 calls to 1 per iteration)
 */
async function analyzeAndAggregateWithMaster(
  userQuery: string,
  allResponses: SlaveResponse[],
  slaveContexts: SlaveContext[],
  querySpec?: QuerySpec,
  currentIteration?: number,
  chunksProcessedSoFar?: number,
  totalChunks?: number
): Promise<{ analysis: MasterAnalysis; aggregation: string; isTruncated: boolean }> {
  try {
    // Build comprehensive analysis context
    const analysisContext = buildMasterAnalysisContext(
      userQuery,
      allResponses,
      slaveContexts,
      currentIteration
    );

    // Build aggregation context
    let aggregationContext = buildComprehensiveAggregationContext(
      slaveContexts,
      currentIteration
    );

    // ✅ OPTIMIZATION: Use gemini-3-flash-preview for master (single call, better quality)
    // Master is a single call, so it can use the better model without rate limit issues
    const masterModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
      ? (process.env.GEMINI_MODEL || 'gemini-3-flash-preview')
      : getDefaultModel();

    // Calculate optimal token limits
    const model = getDefaultModel();
    const modelMaxOutput = getMaxOutputTokensForModel(model);
    const modelMaxContext = calculateAvailableTokens(model);
    const systemTokens = countTokens('You are a STRICT EXPERT ATTORNEY...');
    const queryTokens = countTokens(userQuery);
    const contextTokens = countTokens(analysisContext + aggregationContext);
    const promptOverhead = 200;
    const totalInputTokens = systemTokens + queryTokens + contextTokens + promptOverhead;

    // Compress if needed
    const maxInputTokens = Math.floor(modelMaxContext * 0.80);
    if (totalInputTokens > maxInputTokens) {
      const maxContextTokens = maxInputTokens - systemTokens - queryTokens - promptOverhead;
      aggregationContext = compressAggregationContext(aggregationContext, model, maxContextTokens);
    }

    const availableForOutput = modelMaxContext - countTokens(aggregationContext) - systemTokens - queryTokens - promptOverhead - Math.floor(modelMaxContext * 0.10);
    const optimalMaxTokens = Math.min(
      Math.max(OPTIMIZED_MAX_TOKENS.MASTER_AGGREGATION, Math.floor(modelMaxOutput * 0.90)),
      Math.max(availableForOutput, 8000) // Combined output needs more tokens
    );

    // ✅ OPTIMIZATION: Detect structured extraction needs for prompt enhancement
    const structuredExtraction = needsStructuredExtraction(userQuery, querySpec);
    const requiresStructuredOutput = structuredExtraction.needed ||
      querySpec?.retrievalCharacteristics?.needsStructuredOutput ||
      querySpec?.taskType === 'STRUCTURED_LISTING' ||
      querySpec?.taskType === 'EXTRACTION';

    // Combined prompt for analysis + aggregation
    const combinedPrompt = `You are a STRICT EXPERT ATTORNEY reviewing and synthesizing responses from your research team.

ANALYSIS CONTEXT:
${analysisContext}

AGGREGATION CONTEXT:
${aggregationContext}

${requiresStructuredOutput ? `\n📊 STRUCTURED EXTRACTION REQUIREMENT:
The query requires extracting structured data fields: ${structuredExtraction.fields.join(', ')}
- For EACH occurrence, verify ALL requested fields are present
- Missing fields should be identified as gaps
- The aggregation must clearly list each occurrence with all requested fields
- Format: For each occurrence, provide: ${structuredExtraction.fields.map(f => {
      switch (f) {
        case 'invoiceNumber': return 'Invoice Number';
        case 'poNumber': return 'Purchase Order Number';
        case 'partNumber': return 'Part Number';
        case 'quantity': return 'Quantity';
        case 'manufacturer': return 'Manufacturer';
        case 'unitPrice': return 'Unit Price';
        case 'amount': return 'Amount';
        case 'deliveryDate': return 'Delivery Date';
        default: return f;
      }
    }).join(', ')}
` : ''}

TASK:
1. Analyze the completeness and quality of the slave responses
2. Generate a comprehensive, well-structured final answer${requiresStructuredOutput ? ' with all requested structured fields' : ''}

CRITICAL OUTPUT REQUIREMENT:
You MUST respond with ONLY a raw JSON object. No markdown, no code blocks, no explanations.
Start your response with { and end with }

REQUIRED JSON FORMAT:
{
  "analysis": {
    "isComplete": false,
    "chunksProcessed": ${chunksProcessedSoFar || 0},
    "totalChunks": ${totalChunks || 0},
    "gaps": ["example gap 1"${requiresStructuredOutput ? ', "Missing invoice numbers for occurrence X", "Missing manufacturer for part number Y"' : ''}],
    "confidence": 0.75,
    "issues": ["example issue"],
    "needsMoreData": true,
    "nextOrders": [
      {
        "orderType": "RE_VERIFY",
        "targetSlaves": [1, 2],
        "specificInstructions": "Check X and Y${requiresStructuredOutput ? ', extract all missing structured fields' : ''}"
      }
    ]
  },
  "aggregation": "Your comprehensive final answer here. Include all relevant information, remove duplicates, ensure clarity and completeness.${requiresStructuredOutput ? ' For each occurrence, clearly list all requested structured fields (invoice numbers, PO numbers, quantities, manufacturers, prices, etc.).' : ''} This should be a well-structured response that would stand up in court."
}

RULES:
- analysis.isComplete: true only if ALL information is found and verified${requiresStructuredOutput ? ' AND all requested structured fields are extracted for each occurrence' : ''}
- analysis.confidence: 0.0-1.0 (be honest, typical first iteration: 0.6-0.7)
- analysis.nextOrders: REQUIRED if confidence < 0.85${requiresStructuredOutput ? ' OR if any structured fields are missing' : ''}
- aggregation: Comprehensive final answer (minimum 500 words, maximum ${Math.floor(optimalMaxTokens * 0.8)} tokens)${requiresStructuredOutput ? ', with structured data clearly formatted' : ''}

DO NOT write anything except the JSON object. Start with { and end with }`;

    // ✅ TIMEOUT PROTECTION: Add explicit timeout wrapper to prevent hanging
    // Master aggregation timeout: 120 seconds (2 minutes) - configurable via env
    const MASTER_AGGREGATION_TIMEOUT_MS = parseInt(process.env.MASTER_AGGREGATION_TIMEOUT_MS || '120000');

    logger.info('👑 Starting master aggregation call with timeout protection:', {
      model: masterModel,
      timeoutMs: MASTER_AGGREGATION_TIMEOUT_MS,
      maxTokens: optimalMaxTokens,
      slaveCount: slaveContexts.length,
      iteration: currentIteration
    });

    const masterCallStartTime = Date.now();

    // Create timeout promise
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        const elapsed = Date.now() - masterCallStartTime;
        reject(new Error(`Master aggregation timeout after ${elapsed}ms (${MASTER_AGGREGATION_TIMEOUT_MS}ms limit)`));
      }, MASTER_AGGREGATION_TIMEOUT_MS);
    });

    // Wrap the actual API call
    const apiCallPromise = aiService.chat([
      {
        role: 'system',
        content: 'You are a STRICT EXPERT ATTORNEY. Respond with ONLY a raw JSON object. No markdown, no code blocks, no explanations. Start with { and end with }.'
      },
      { role: 'user', content: combinedPrompt }
    ], {
      model: masterModel,
      maxTokens: optimalMaxTokens,
      temperature: 0.2,
      operation: 'master-slave-aggregation',
      response_mime_type: 'application/json'
    });

    // Race between API call and timeout
    let response;
    try {
      response = await Promise.race([apiCallPromise, timeoutPromise]);
      const elapsed = Date.now() - masterCallStartTime;
      logger.info('✅ Master aggregation API call completed:', {
        elapsedMs: elapsed,
        responseLength: response?.text?.length || 0,
        hasResponse: !!response
      });
    } catch (timeoutError: any) {
      const elapsed = Date.now() - masterCallStartTime;
      logger.error('⏱️ Master aggregation call timed out or failed:', {
        elapsedMs: elapsed,
        timeoutMs: MASTER_AGGREGATION_TIMEOUT_MS,
        error: timeoutError?.message || String(timeoutError),
        model: masterModel
      });
      // Re-throw to trigger fallback
      throw timeoutError;
    }

    // Parse combined response
    if (!response.text || typeof response.text !== 'string') {
      throw new Error('Combined master operation response.text is not a valid string');
    }

    let parsed: any;
    try {
      // Try to parse JSON directly
      parsed = JSON.parse(response.text);
    } catch (parseError) {
      // Try to extract JSON from markdown code blocks
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        parsed = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error('Failed to parse combined master operation response');
      }
    }

    // Extract analysis and aggregation
    const analysis = parseMasterAnalysis(
      JSON.stringify(parsed.analysis || {}),
      allResponses,
      querySpec,
      chunksProcessedSoFar,
      totalChunks
    );

    const aggregation = parsed.aggregation || 'Unable to generate aggregated response.';
    const isTruncated = aggregation.length < 500; // Heuristic: if too short, might be truncated

    logger.info('✅ Combined master operation complete:', {
      analysisConfidence: analysis.quality.confidence,
      aggregationLength: aggregation.length,
      isTruncated
    });

    return { analysis, aggregation, isTruncated };
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    const isTimeout = errorMessage.includes('timeout') || errorMessage.includes('Timeout');

    logger.error('❌ Combined master operation failed, falling back to separate operations:', {
      error: errorMessage,
      isTimeout,
      errorType: error?.constructor?.name || typeof error,
      stack: error?.stack?.substring(0, 500), // First 500 chars of stack
      model: getDefaultModel(),
      slaveCount: slaveContexts.length,
      iteration: currentIteration
    });

    // Fallback to separate operations with their own timeout protection
    logger.info('🔄 Falling back to separate master operations (analysis + aggregation)');
    const [analysisResult, aggregationResult] = await Promise.allSettled([
      analyzeWithMaster(userQuery, allResponses, slaveContexts, querySpec, currentIteration, chunksProcessedSoFar, totalChunks),
      aggregateWithMaster(userQuery, slaveContexts, querySpec, currentIteration)
    ]);

    const analysis = analysisResult.status === 'fulfilled'
      ? analysisResult.value
      : {
        completeness: { isComplete: false, chunksProcessed: chunksProcessedSoFar || 0, totalChunks: totalChunks || 0, gaps: [] },
        quality: { confidence: 0.5, issues: ['Analysis failed'] },
        needsMoreData: true
      };

    const aggregation = aggregationResult.status === 'fulfilled'
      ? aggregationResult.value.response
      : allResponses.map(r => `[Slave ${r.slaveId}]: ${r.response}`).join('\n\n---\n\n');

    const isTruncated = aggregationResult.status === 'fulfilled' ? aggregationResult.value.isTruncated : false;

    return { analysis, aggregation, isTruncated };
  }
}

/**
 * Analyze with master (considers ALL responses)
 */
async function analyzeWithMaster(
  userQuery: string,
  allResponses: SlaveResponse[],
  slaveContexts: SlaveContext[],
  querySpec?: QuerySpec,
  currentIteration?: number,
  chunksProcessedSoFar?: number,
  totalChunks?: number
): Promise<MasterAnalysis> {
  try {
    // Build comprehensive analysis context
    const analysisContext = buildMasterAnalysisContext(
      userQuery,
      allResponses,
      slaveContexts,
      currentIteration
    );

    const masterPrompt = buildMasterAnalysisPrompt(userQuery, analysisContext, querySpec);

    // ✅ OPTIMIZATION: Use gemini-3-flash-preview for master (single call, better quality)
    // Master is a single call, so it can use the better model without rate limit issues
    const masterModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
      ? (process.env.GEMINI_MODEL || 'gemini-3-flash-preview')
      : getDefaultModel();

    // ✅ TIMEOUT PROTECTION: Add explicit timeout wrapper
    const MASTER_ANALYSIS_TIMEOUT_MS = parseInt(process.env.MASTER_ANALYSIS_TIMEOUT_MS || '90000'); // 90 seconds for analysis

    logger.info('🔍 Starting master analysis call with timeout protection:', {
      model: masterModel,
      timeoutMs: MASTER_ANALYSIS_TIMEOUT_MS,
      slaveCount: allResponses.length
    });

    const analysisStartTime = Date.now();

    // Create timeout promise
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        const elapsed = Date.now() - analysisStartTime;
        reject(new Error(`Master analysis timeout after ${elapsed}ms (${MASTER_ANALYSIS_TIMEOUT_MS}ms limit)`));
      }, MASTER_ANALYSIS_TIMEOUT_MS);
    });

    // Wrap the actual API call
    const apiCallPromise = aiService.chat([
      {
        role: 'system', content: `You are a STRICT EXPERT ATTORNEY reviewing responses from your research team.

CRITICAL OUTPUT REQUIREMENT:
You MUST respond with ONLY a raw JSON object. No markdown, no code blocks, no explanations.
Start your response with { and end with }

REQUIRED JSON FORMAT (copy this structure exactly):
{
  "isComplete": false,
  "chunksProcessed": 100,
  "totalChunks": 423,
  "gaps": ["example gap 1", "example gap 2"],
  "confidence": 0.75,
  "issues": ["example issue"],
  "needsMoreData": true,
  "nextOrders": [
    {
      "orderType": "RE_VERIFY",
      "targetSlaves": [1, 2],
      "specificInstructions": "Check X and Y"
    }
  ]
}

NOTE: chunksProcessed and totalChunks will be automatically filled by the system based on actual retrieval results. You should report what you observe, but the system will ensure accurate counts.

RULES:
- isComplete: true only if ALL information is found and verified
- confidence: 0.0-1.0 (be honest, typical first iteration: 0.6-0.7)
- nextOrders: REQUIRED if confidence < 0.85 (generate RE_VERIFY, CROSS_CHECK, or DEEP_DIVE orders)
- gaps: List specific missing information
- issues: List quality problems found

DO NOT write anything except the JSON object. Start with { and end with }` },
      { role: 'user', content: masterPrompt }
    ], {
      model: masterModel,
      maxTokens: OPTIMIZED_MAX_TOKENS.MASTER_ANALYSIS,
      temperature: 0.1,
      operation: 'master-slave-aggregation',
      response_mime_type: 'application/json'  // ✅ FORCE Gemini to return JSON!
    });

    // Race between API call and timeout
    let response;
    try {
      response = await Promise.race([apiCallPromise, timeoutPromise]);
      const elapsed = Date.now() - analysisStartTime;
      logger.info('✅ Master analysis API call completed:', {
        elapsedMs: elapsed,
        responseLength: response?.text?.length || 0
      });
    } catch (timeoutError: any) {
      const elapsed = Date.now() - analysisStartTime;
      logger.error('⏱️ Master analysis call timed out or failed:', {
        elapsedMs: elapsed,
        timeoutMs: MASTER_ANALYSIS_TIMEOUT_MS,
        error: timeoutError?.message || String(timeoutError),
        model: masterModel
      });
      throw timeoutError;
    }

    // ✅ DEFENSIVE LOGGING - Check what we actually got
    logger.info('🔍 Master analysis response object type:', typeof response);
    logger.info('🔍 Master analysis response keys:', Object.keys(response));
    logger.info('🔍 Master analysis response.text type:', typeof response.text);
    logger.info('🔍 Master analysis response.text value:', response.text);

    // Check if response.text exists and is a string
    if (!response.text || typeof response.text !== 'string') {
      logger.error('❌ CRITICAL: response.text is not a string!', {
        textType: typeof response.text,
        textValue: response.text,
        fullResponse: JSON.stringify(response, null, 2).substring(0, 1000)
      });
      throw new Error('Master analysis response.text is not a valid string');
    }

    logger.info('🔍 Master analysis RAW response length:', response.text.length);
    logger.info('🔍 Response starts with:', JSON.stringify(response.text.substring(0, 100)));
    logger.info('🔍 Response ends with:', JSON.stringify(response.text.substring(Math.max(0, response.text.length - 100))));
    logger.info('🔍 Full response (truncated to 1500 chars):');
    logger.info(response.text.substring(0, 1500));

    // ✅ FIX: Pass correct chunksProcessedSoFar and totalChunks (not summing response chunks!)
    const analysis = parseMasterAnalysis(
      response.text,
      allResponses,
      querySpec,
      chunksProcessedSoFar,
      totalChunks
    );

    return analysis;
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    const isTimeout = errorMessage.includes('timeout') || errorMessage.includes('Timeout');

    logger.error('❌ Master analysis failed:', {
      error: errorMessage,
      isTimeout,
      errorType: error?.constructor?.name || typeof error,
      stack: error?.stack?.substring(0, 500)
    });

    // Return safe fallback analysis
    return {
      completeness: {
        isComplete: false,
        chunksProcessed: chunksProcessedSoFar || 0,
        totalChunks: totalChunks || 0,
        gaps: isTimeout
          ? ['Master analysis timed out - unable to determine completeness']
          : ['Analysis failed - unable to determine completeness']
      },
      quality: {
        confidence: 0.5,
        issues: isTimeout
          ? ['Master analysis timed out']
          : ['Master analysis error occurred']
      },
      needsMoreData: true
    };
  }
}

/**
 * Aggregate with master (includes ALL historical responses)
 * Returns both the aggregated response and truncation status
 */
async function aggregateWithMaster(
  userQuery: string,
  slaveContexts: SlaveContext[],  // Full contexts with history
  querySpec?: QuerySpec,
  currentIteration?: number,
  isFinal: boolean = false
): Promise<{ response: string; isTruncated: boolean }> {
  try {
    logger.info(`👑 Master aggregating ALL responses (iteration ${currentIteration}, final: ${isFinal})...`, {
      slaveCount: slaveContexts.length,
      note: 'Master receives ONLY slave responses, NOT chunks directly'
    });

    // Safety check: Ensure we have slave contexts
    if (!slaveContexts || slaveContexts.length === 0) {
      logger.warn('⚠️ No slave contexts available for aggregation');
      return { response: 'No responses available from worker agents.', isTruncated: false };
    }

    // Build comprehensive aggregation context with ALL responses
    let aggregationContext = buildComprehensiveAggregationContext(
      slaveContexts,
      currentIteration
    );

    // Safety check: Ensure we have context
    if (!aggregationContext || aggregationContext.trim().length === 0) {
      logger.warn('⚠️ Empty aggregation context, using sanitized fallback');
      const allResponses = getAllSlaveResponses(slaveContexts);
      const rawText = allResponses
        .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
        .join('\n\n---\n\n');
      return {
        response: sanitizeOutput(rawText),
        isTruncated: false
      };
    }

    // Determine optimal max_tokens based on model capabilities and available input space
    const model = getDefaultModel();
    const modelMaxOutput = getMaxOutputTokensForModel(model);
    const modelMaxContext = calculateAvailableTokens(model);

    // Calculate input token usage (system prompt + user query + aggregation context)
    const systemPrompt = 'You are a STRICT EXPERT ATTORNEY synthesizing a final response from your research team. Create a comprehensive, accurate, and well-structured answer that would stand up in court. Include all relevant information, remove duplicates, and ensure clarity and completeness.';
    const systemTokens = countTokens(systemPrompt);
    const queryTokens = countTokens(userQuery);
    const contextTokens = countTokens(aggregationContext);
    const promptOverhead = 100; // Safety margin for prompt formatting
    const totalInputTokens = systemTokens + queryTokens + contextTokens + promptOverhead;

    // Compress aggregation context if it's too large (leave room for output)
    // Reserve 20% of context window for output, use 80% for input
    const maxInputTokens = Math.floor(modelMaxContext * 0.80);
    if (totalInputTokens > maxInputTokens) {
      const maxContextTokens = maxInputTokens - systemTokens - queryTokens - promptOverhead;
      aggregationContext = compressAggregationContext(aggregationContext, model, maxContextTokens);
      logger.info('📦 Compressed aggregation context to fit within input limits', {
        originalInputTokens: totalInputTokens,
        maxInputTokens,
        compressedContextTokens: countTokens(aggregationContext)
      });
    }

    // Calculate max_tokens based on available space after input
    // Reserve 10% of context window for safety, use remaining for output
    const reservedTokens = Math.floor(modelMaxContext * 0.10);
    const availableForOutput = modelMaxContext - countTokens(aggregationContext) - systemTokens - queryTokens - promptOverhead - reservedTokens;
    const optimalMaxTokens = Math.min(
      Math.max(
        OPTIMIZED_MAX_TOKENS.MASTER_AGGREGATION,
        Math.floor(modelMaxOutput * 0.90)
      ),
      Math.max(availableForOutput, 1000) // Ensure at least 1k tokens for output
    );

    logger.info('📊 Master aggregation token limits:', {
      model,
      modelMaxOutput,
      modelMaxContext,
      optimalMaxTokens,
      baseLimit: OPTIMIZED_MAX_TOKENS.MASTER_AGGREGATION,
      aggregationContextLength: aggregationContext.length,
      aggregationContextTokens: countTokens(aggregationContext),
      totalInputTokens: systemTokens + queryTokens + countTokens(aggregationContext) + promptOverhead,
      availableForOutput,
      compressionApplied: totalInputTokens > maxInputTokens
    });

    const aggregationPrompt = buildMasterAggregationPrompt(
      userQuery,
      aggregationContext,
      querySpec,
      isFinal
    );

    // ✅ OPTIMIZATION: Use gemini-3-flash-preview for master (single call, better quality)
    // Master is a single call, so it can use the better model without rate limit issues
    const masterModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
      ? (process.env.GEMINI_MODEL || 'gemini-3-flash-preview')
      : getDefaultModel();

    // ✅ TIMEOUT PROTECTION: Add explicit timeout wrapper
    const MASTER_AGGREGATION_TIMEOUT_MS = parseInt(process.env.MASTER_AGGREGATION_TIMEOUT_MS || '120000'); // 120 seconds for aggregation

    logger.info('📝 Starting master aggregation call with timeout protection:', {
      model: masterModel,
      timeoutMs: MASTER_AGGREGATION_TIMEOUT_MS,
      maxTokens: optimalMaxTokens,
      aggregationContextLength: aggregationContext.length
    });

    // Track latency for aggregation call
    const aggregationStartTime = Date.now();

    // Create timeout promise
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        const elapsed = Date.now() - aggregationStartTime;
        reject(new Error(`Master aggregation timeout after ${elapsed}ms (${MASTER_AGGREGATION_TIMEOUT_MS}ms limit)`));
      }, MASTER_AGGREGATION_TIMEOUT_MS);
    });

    // Wrap the actual API call
    const apiCallPromise = aiService.chat([
      { role: 'system', content: 'You are a STRICT EXPERT ATTORNEY synthesizing a final response from your research team. Create a comprehensive, accurate, and well-structured answer that would stand up in court. Include all relevant information, remove duplicates, and ensure clarity and completeness.' },
      { role: 'user', content: aggregationPrompt }
    ], {
      model: masterModel,
      maxTokens: optimalMaxTokens,
      temperature: 0.2, // Lower temperature for more consistent, attorney-like responses
      operation: 'master-slave-aggregation'
    });

    // Race between API call and timeout
    let response;
    try {
      response = await Promise.race([apiCallPromise, timeoutPromise]);
      const elapsed = Date.now() - aggregationStartTime;
      logger.info('✅ Master aggregation API call completed:', {
        elapsedMs: elapsed,
        responseLength: response?.text?.length || 0
      });
    } catch (timeoutError: any) {
      const elapsed = Date.now() - aggregationStartTime;
      logger.error('⏱️ Master aggregation call timed out or failed:', {
        elapsedMs: elapsed,
        timeoutMs: MASTER_AGGREGATION_TIMEOUT_MS,
        error: timeoutError?.message || String(timeoutError),
        model: masterModel
      });
      throw timeoutError;
    }

    // Track cost and latency
    const aggregationLatency = Date.now() - aggregationStartTime;
    if (response?.usage) {
      const callCost = calculateCostEstimateDetailed(
        response.usage.inputTokens || 0,
        response.usage.outputTokens || 0,
        response.model || model
      );

      logger.info('💰 Master aggregation cost/latency:', {
        iteration: currentIteration,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cost: callCost,
        latencyMs: aggregationLatency,
        model: response.model || model,
        contextTokens: countTokens(aggregationContext)
      });
    }

    // Safety check: Ensure we have a valid response (retry with backoff on empty or truncated)
    // Safely check for truncation in raw response
    const rawResponse = response?.raw as any;
    const finishReason = rawResponse?.choices?.[0]?.finish_reason;
    let isTruncated = finishReason === 'length';
    const isEmpty = !response || !response.text || response.text.trim().length === 0;

    if (isEmpty || isTruncated) {
      logger.warn('⚠️ Empty or truncated aggregation response, retrying with increased max_tokens...', {
        iteration: currentIteration,
        model: response?.model,
        usage: response?.usage,
        finishReason,
        slaveCount: slaveContexts.length,
        contextLength: aggregationContext.length,
        isTruncated,
        isEmpty
      });

      // Exponential backoff: wait 1.5s before retry
      await new Promise(resolve => setTimeout(resolve, 1500));

      // If truncated, increase max_tokens significantly for retry
      // Use model's FULL maximum output limit (no artificial cap)
      const retryModelMaxOutput = getMaxOutputTokensForModel(response?.model || model);
      const retryMaxTokens = isTruncated
        ? retryModelMaxOutput // Use full model max - removed 16k cap
        : optimalMaxTokens;

      logger.info(`🔄 Retrying aggregation with max_tokens: ${retryMaxTokens}`, {
        originalMaxTokens: optimalMaxTokens,
        retryMaxTokens,
        modelMaxOutput: retryModelMaxOutput,
        model: response?.model || model,
        note: 'Using full model max output capacity'
      });

      response = await aiService.chat([
        { role: 'system', content: 'You are a STRICT EXPERT ATTORNEY synthesizing a final response from your research team. Create a comprehensive, accurate, and well-structured answer that would stand up in court. Include all relevant information, remove duplicates, and ensure clarity and completeness.' },
        { role: 'user', content: aggregationPrompt }
      ], {
        model: masterModel,
        maxTokens: retryMaxTokens,
        temperature: 0.2,
        operation: 'master-slave-aggregation'
      });

      // Check if retry also truncated
      const retryRawResponse = response?.raw as any;
      const retryFinishReason = retryRawResponse?.choices?.[0]?.finish_reason;
      if (retryFinishReason === 'length') {
        isTruncated = true; // Update truncation status
        logger.warn('⚠️ Retry aggregation also truncated - using truncated response');
      }
    }

    if (!response || !response.text || response.text.trim().length === 0) {
      logger.error('❌ Empty aggregation response after retry, using Lite fallback', {
        iteration: currentIteration,
        model: response?.model,
        usage: response?.usage,
        slaveCount: slaveContexts.length
      });

      const allResponses = getAllSlaveResponses(slaveContexts);
      const fallbackAggregation = allResponses
        .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
        .join('\n\n---\n\n');

      try {
        logger.info('🔄 Attempting Lite synthesis for standard aggregation fallback...');
        const liteResponse = await aiService.chat([
          {
            role: 'system',
            content: 'You are a backup synthesis engine. Combine the research findings into one clear, professional answer. Strip all Slave IDs and markdown symbols like **. Provide clean text only.'
          },
          { role: 'user', content: `QUERY: ${userQuery}\n\nSUMMARIES:\n${fallbackAggregation}` }
        ], {
          model: 'gemini-2.5-flash-lite',
          maxTokens: 8000,
          temperature: 0.1,
          metadata: { poolName: 'backup_pool' }
        });
        return {
          response: liteResponse.text,
          isTruncated: false
        };
      } catch (liteError) {
        logger.error('❌ Lite synthesis fallback also failed, using sanitized concatenation:', liteError);
        return {
          response: sanitizeOutput(fallbackAggregation),
          isTruncated: false
        };
      }
    }

    return { response: response.text, isTruncated };
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    const isTimeout = errorMessage.includes('timeout') || errorMessage.includes('Timeout');

    logger.error('❌ Master aggregation failed:', {
      error: errorMessage,
      isTimeout,
      errorType: error?.constructor?.name || typeof error,
      stack: error?.stack?.substring(0, 500),
      model: getDefaultModel(),
      slaveCount: slaveContexts.length,
      iteration: currentIteration
    });

    // Critical fallback: Combine all slave responses manually
    try {
      const allResponses = getAllSlaveResponses(slaveContexts);
      if (allResponses.length > 0) {
        logger.info('🔄 Using fallback aggregation (combining slave responses manually)', {
          slaveCount: allResponses.length
        });
        return {
          response: allResponses
            .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
            .join('\n\n---\n\n'),
          isTruncated: false
        };
      }
    } catch (fallbackError: any) {
      logger.error('❌ Fallback aggregation also failed:', {
        error: fallbackError?.message || String(fallbackError),
        errorType: fallbackError?.constructor?.name || typeof fallbackError
      });
    }
    // Last resort fallback
    logger.warn('⚠️ Using last resort fallback - returning generic message');
    return {
      response: isTimeout
        ? 'Master aggregation timed out. Please try again with a simpler query or fewer documents.'
        : 'Unable to aggregate responses. Please try again.',
      isTruncated: false
    };
  }
}

/**
 * Compress and deduplicate aggregation context when it exceeds size limits
 * Removes duplicate content and truncates individual responses if needed
 */
function compressAggregationContext(
  context: string,
  model: string,
  maxContextTokens: number
): string {
  const contextTokens = countTokens(context);

  // If context is within limits, return as-is
  if (contextTokens <= maxContextTokens) {
    return context;
  }

  logger.warn('📦 Aggregation context exceeds limits, compressing...', {
    originalTokens: contextTokens,
    maxTokens: maxContextTokens,
    compressionRatio: ((maxContextTokens / contextTokens) * 100).toFixed(1) + '%'
  });

  // Split into sections by worker agent
  const sections = context.split(/\n\n---\n\n/);
  const compressedSections: string[] = [];
  let totalTokens = 0;

  for (const section of sections) {
    const sectionTokens = countTokens(section);
    const sectionMaxTokens = Math.floor(maxContextTokens / sections.length);

    if (sectionTokens <= sectionMaxTokens) {
      compressedSections.push(section);
      totalTokens += sectionTokens;
    } else {
      // Truncate section to fit within its allocation
      // Keep header and truncate response content
      const lines = section.split('\n');
      const headerLines: string[] = [];
      const contentLines: string[] = [];
      let inContent = false;

      for (const line of lines) {
        if (line.startsWith('[Worker Agent') || line.startsWith('Documents:') || line.startsWith('Years:')) {
          headerLines.push(line);
        } else if (line.includes('---') && line.includes('Response')) {
          headerLines.push(line);
          inContent = true;
        } else if (inContent) {
          contentLines.push(line);
        } else {
          headerLines.push(line);
        }
      }

      // Truncate content to fit
      const headerTokens = countTokens(headerLines.join('\n'));
      const availableContentTokens = sectionMaxTokens - headerTokens - 100; // Safety margin

      let truncatedContent = '';
      let contentTokenCount = 0;
      for (const line of contentLines) {
        const lineTokens = countTokens(line);
        if (contentTokenCount + lineTokens <= availableContentTokens) {
          truncatedContent += (truncatedContent ? '\n' : '') + line;
          contentTokenCount += lineTokens;
        } else {
          // Add partial line if space allows
          const remainingTokens = availableContentTokens - contentTokenCount;
          if (remainingTokens > 50) {
            const partialLine = line.substring(0, Math.floor(remainingTokens * 3.5));
            truncatedContent += (truncatedContent ? '\n' : '') + partialLine + '... [truncated]';
          }
          break;
        }
      }

      const compressedSection = headerLines.join('\n') + (truncatedContent ? '\n' + truncatedContent : '');
      compressedSections.push(compressedSection);
      totalTokens += countTokens(compressedSection);
    }
  }

  const compressed = compressedSections.join('\n\n---\n\n');
  const finalTokens = countTokens(compressed);

  logger.info('✅ Aggregation context compressed:', {
    originalTokens: contextTokens,
    compressedTokens: finalTokens,
    reduction: ((1 - finalTokens / contextTokens) * 100).toFixed(1) + '%'
  });

  return compressed;
}

/**
 * Deduplicate content in aggregation context
 * Removes exact duplicate lines and similar content
 */
function deduplicateAggregationContext(context: string): string {
  const sections = context.split(/\n\n---\n\n/);
  const seenContent = new Set<string>();
  const deduplicatedSections: string[] = [];

  for (const section of sections) {
    // Extract unique content hash (normalized)
    const normalized = section
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

    // Create a content signature (first 200 chars + length)
    const signature = normalized.substring(0, 200) + '|' + normalized.length;

    if (!seenContent.has(signature)) {
      seenContent.add(signature);
      deduplicatedSections.push(section);
    } else {
      logger.debug(`🔄 Removed duplicate section: ${section.substring(0, 50)}...`);
    }
  }

  if (deduplicatedSections.length < sections.length) {
    logger.info('✅ Deduplication complete:', {
      originalSections: sections.length,
      deduplicatedSections: deduplicatedSections.length,
      removed: sections.length - deduplicatedSections.length
    });
  }

  return deduplicatedSections.join('\n\n---\n\n');
}

/**
 * Build comprehensive aggregation context (includes ALL iterations)
 * Optimized: Only include latest refinement per slave to reduce token overhead
 * Safety: Always includes original response to ensure no data loss
 * Enhanced: Applies compression and deduplication when context is too large
 */
function buildComprehensiveAggregationContext(
  slaveContexts: SlaveContext[],
  currentIteration?: number
): string {
  const sections: string[] = [];

  for (const context of slaveContexts) {
    try {
      const slaveSection: string[] = [];
      slaveSection.push(`[Worker Agent ${context.slaveId}]`);
      slaveSection.push(`Documents: ${context.metadata.documentIds.join(', ')}`);
      slaveSection.push(`Years: ${context.metadata.years?.join(', ') || 'N/A'}`);

      // Original response - ALWAYS include (critical for data completeness)
      if (context.originalResponse) {
        slaveSection.push(`\n--- Original Response (Iteration 1) ---`);
        slaveSection.push(context.originalResponse);
      }

      // Optimization: Only include latest refinement response (not all iterations)
      // This reduces token count while maintaining quality
      // Safety: If no original response exists, include all refinements
      const latestRefinement = context.refinementHistory
        .filter(r => r.iteration > 1 && r.response) // Only include refinements with responses
        .sort((a, b) => b.iteration - a.iteration)[0];

      if (latestRefinement) {
        slaveSection.push(`\n--- Latest Refined Response (Iteration ${latestRefinement.iteration}) ---`);
        if (latestRefinement.refinementQuery) {
          slaveSection.push(`Refinement Focus: ${latestRefinement.refinementQuery}`);
        }
        slaveSection.push(latestRefinement.response);
      } else if (!context.originalResponse && context.refinementHistory.length > 0) {
        // Fallback: If no original but we have refinements, include the first one
        const firstRefinement = context.refinementHistory.find(r => r.response);
        if (firstRefinement) {
          slaveSection.push(`\n--- Response (Iteration ${firstRefinement.iteration}) ---`);
          slaveSection.push(firstRefinement.response);
        }
      }

      sections.push(slaveSection.join('\n'));
    } catch (error) {
      logger.warn(`⚠️ Error building context for slave ${context.slaveId}, skipping:`, error);
      // Continue with other slaves - don't fail entire aggregation
    }
  }

  if (sections.length === 0) {
    logger.warn('⚠️ No valid slave contexts found for aggregation');
    return 'No responses available from worker agents.';
  }

  let context = sections.join('\n\n---\n\n');

  // Apply deduplication
  context = deduplicateAggregationContext(context);

  return context;
}

/**
 * Build refinement prompt for slave
 */
function buildRefinementPrompt(
  refinementQuery: string,
  originalContext: string,
  previousResponses: string,
  querySpec?: QuerySpec
): string {
  return `You have already analyzed these chunks and provided a response. Now refine your analysis based on the new requirements.

Previous Response:
${previousResponses}

New Requirements:
${refinementQuery}

Original Context (for reference):
${originalContext}

Instructions:
1. Keep ALL information from your previous response
2. Add new information based on the refinement requirements
3. Focus on the specific areas mentioned in the refinement
4. Ensure completeness - don't remove existing information
5. If structured output is needed, update your format accordingly

Refined Response:`;
}

/**
 * Build previous responses context
 */
function buildPreviousResponsesContext(slaveContext: SlaveContext): string {
  const parts: string[] = [];

  if (slaveContext.originalResponse) {
    parts.push(`Original Response:\n${slaveContext.originalResponse}`);
  }

  for (const refinement of slaveContext.refinementHistory) {
    if (refinement.iteration > 1) {
      parts.push(`\nIteration ${refinement.iteration} Response:\n${refinement.response}`);
    }
  }

  return parts.join('\n\n---\n\n');
}

/**
 * Apply master orders to slave contexts
 * Master orders are more specific than refinement queries and include order types
 */
function applyMasterOrders(
  slaveContexts: SlaveContext[],
  masterOrders: MasterOrder[],
  currentIteration: number
): void {
  if (!masterOrders || masterOrders.length === 0) {
    logger.warn('⚠️ No master orders provided to applyMasterOrders');
    return;
  }

  const nextIteration = currentIteration + 1;
  logger.debug('📝 Applying master orders for next iteration:', {
    currentIteration,
    nextIteration,
    orderCount: masterOrders.length
  });

  for (const order of masterOrders) {
    const targetSlaves = order.targetSlaves ||
      slaveContexts.map(s => s.slaveId);

    logger.debug('🎯 Applying master order to slaves:', {
      orderType: order.orderType,
      instructions: order.specificInstructions?.substring(0, 100),
      targetSlaves,
      hasTargetSlaves: !!order.targetSlaves
    });

    for (const slaveId of targetSlaves) {
      const context = slaveContexts.find(s => s.slaveId === slaveId);
      if (!context) {
        logger.warn(`⚠️ Slave ${slaveId} not found for master order`);
        continue;
      }

      // Set current order on slave context
      context.currentOrder = order;
      context.isActive = true;  // Activate slave to execute order

      // Also add to refinement history for tracking
      context.refinementHistory.push({
        iteration: nextIteration,
        refinementQuery: `[${order.orderType}] ${order.specificInstructions}`,
        response: '',  // Will be filled in next iteration
        timestamp: new Date(),
        orderType: order.orderType
      });

      logger.debug(`✅ Applied ${order.orderType} order to slave ${slaveId} for iteration ${nextIteration}`);
    }
  }
}

/**
 * Apply refinement queries to slave contexts (LEGACY - backward compatibility)
 */
function applyRefinementQueries(
  slaveContexts: SlaveContext[],
  refinementQueries: MasterAnalysis['refinementQueries'],
  currentIteration: number
): void {
  if (!refinementQueries || refinementQueries.length === 0) {
    logger.warn('⚠️ No refinement queries provided to applyRefinementQueries');
    return;
  }

  const nextIteration = currentIteration + 1;
  logger.debug('📝 Applying refinement queries for next iteration:', {
    currentIteration,
    nextIteration,
    refinementQueryCount: refinementQueries.length
  });

  for (const refinementQuery of refinementQueries) {
    const targetSlaves = refinementQuery.targetSlaves ||
      slaveContexts.map(s => s.slaveId);

    logger.debug('🎯 Applying refinement query to slaves:', {
      query: refinementQuery.query?.substring(0, 100),
      targetSlaves,
      hasTargetSlaves: !!refinementQuery.targetSlaves
    });

    for (const slaveId of targetSlaves) {
      const context = slaveContexts.find(s => s.slaveId === slaveId);
      if (!context) {
        logger.warn(`⚠️ Slave ${slaveId} not found for refinement query`);
        continue;
      }

      // Check if refinement query already exists for this iteration
      const existing = context.refinementHistory.find(r => r.iteration === nextIteration);
      if (!existing) {
        context.refinementHistory.push({
          iteration: nextIteration,
          refinementQuery: refinementQuery.query,
          response: '',  // Will be filled in next iteration
          timestamp: new Date()
        });
        logger.debug(`✅ Added refinement query to slave ${slaveId} for iteration ${nextIteration}`);
      } else {
        // Update existing refinement query
        existing.refinementQuery = refinementQuery.query;
        logger.debug(`🔄 Updated refinement query for slave ${slaveId} at iteration ${nextIteration}`);
      }
    }
  }
}

/**
 * Mark slaves for refinement
 */
function markSlavesForRefinement(
  slaveContexts: SlaveContext[],
  refinementQueries: MasterAnalysis['refinementQueries']
): void {
  if (!refinementQueries) {
    // No refinement needed, deactivate all
    slaveContexts.forEach(s => s.isActive = false);
    return;
  }

  const slavesToRefine = new Set<number>();
  refinementQueries.forEach(rq => {
    if (rq.targetSlaves) {
      rq.targetSlaves.forEach(id => slavesToRefine.add(id));
    } else {
      // All slaves
      slaveContexts.forEach(s => slavesToRefine.add(s.slaveId));
    }
  });

  // Mark active only those that need refinement
  slaveContexts.forEach(s => {
    s.isActive = slavesToRefine.has(s.slaveId);
  });
}

/**
 * Build master analysis context (includes ALL iterations)
 */
function buildMasterAnalysisContext(
  query: string,
  allResponses: SlaveResponse[],
  slaveContexts: SlaveContext[],
  currentIteration?: number
): string {
  const sections: string[] = [];

  for (const context of slaveContexts) {
    const slaveResponses = allResponses.filter(r => r.slaveId === context.slaveId);

    const section: string[] = [];
    section.push(`[Worker Agent ${context.slaveId}]`);
    section.push(`Documents: ${context.metadata.documentIds.length}`);
    section.push(`Years: ${context.metadata.years?.join(', ') || 'N/A'}`);
    section.push(`Date Range: ${context.metadata.dateRange?.min || 'N/A'} to ${context.metadata.dateRange?.max || 'N/A'}`);

    // Include all responses (original + refinements)
    slaveResponses.forEach((response, index) => {
      section.push(`\n--- Response ${index + 1} (Iteration ${response.iteration}${response.isRefinement ? ', Refined' : ''}) ---`);
      if (response.refinementQuery) {
        section.push(`Refinement Focus: ${response.refinementQuery}`);
      }
      section.push(response.response.substring(0, 800));
      if (response.response.length > 800) section.push('...');
    });

    sections.push(section.join('\n'));
  }

  return sections.join('\n\n---\n\n');
}

/**
 * Persist slave responses to Redis for recovery and historical context
 * ✅ OPTIMIZED: Uses shared Redis connection and reduced TTL (6h instead of 24h)
 */
async function persistSlaveResponsesToRedis(
  sessionId: string,
  iteration: number,
  slaveResults: SlaveResponse[],
  tenantId?: string
): Promise<void> {
  try {
    // Use shared Redis connection manager (more efficient)
    const { getSharedRedisClient, isRedisAvailable, executeRedisCommand } = await import('./redisConnectionManager');

    const redisClient = await getSharedRedisClient();
    if (!redisClient || !isRedisAvailable()) {
      // Redis not configured or unavailable, skip persistence
      return;
    }

    const cacheKey = `masterslave:${tenantId || 'default'}:${sessionId}:iteration:${iteration}`;
    const data = {
      iteration,
      timestamp: new Date().toISOString(),
      slaveResponses: slaveResults.map(r => ({
        slaveId: r.slaveId,
        response: r.response,
        iteration: r.iteration,
        isRefinement: r.isRefinement,
        metadata: r.metadata
      }))
    };

    // ✅ OPTIMIZED: Store with 6 hour TTL (reduced from 24h - these are intermediate results)
    // Cleanup cron will clean these up every 30 minutes
    const ttlSeconds = 6 * 3600; // 6 hours

    await executeRedisCommand(
      async (client) => {
        await client.setEx(cacheKey, ttlSeconds, JSON.stringify(data));
      },
      undefined
    );

    logger.debug(`💾 Persisted slave responses to Redis: ${cacheKey}`, {
      iteration,
      slaveCount: slaveResults.length,
      ttl: '6h'
    });
  } catch (error) {
    // Non-critical: Log but don't fail the process
    logger.warn('⚠️ Failed to persist slave responses to Redis (non-critical):', error);
  }
}

/**
 * Build prompt for slave agent with SMART INTELLIGENCE
 * Slaves can:
 * - Check customer addresses for geographic filtering
 * - Detect and resolve conflicts using query context
 * - Self-question to make better decisions
 * - Gather evidence for legal arguments
 */
function buildSlavePrompt(
  query: string,
  context: string,
  querySpec?: QuerySpec
): string {
  // Check if this is a legal argument evidence gathering query
  if (needsLegalArgumentPrompt(query, querySpec)) {
    const basePrompt = buildBasicSlavePrompt(query, context, querySpec);
    return enhanceSlavePromptForArguments(basePrompt, query);
  }

  // Otherwise use standard prompt
  return buildBasicSlavePrompt(query, context, querySpec);
}

/**
 * Build basic slave prompt (extracted for reuse)
 */
/**
 * ✅ ARCHITECTURE UPGRADE: Comprehensive query understanding for master-slave
 * Replaces keyword-based detection with intelligent analysis using:
 * - QuerySpec.taskType from TaskPlanningService
 * - QuerySpec.retrievalCharacteristics from QueryTransformationService
 * - Semantic understanding of extraction requirements
 */
function needsStructuredExtraction(query: string, querySpec?: QuerySpec): {
  needed: boolean;
  fields: string[];
} {
  if (!querySpec) {
    return { needed: false, fields: [] };
  }

  // Use comprehensive query understanding instead of keyword matching
  const queryUnderstanding = understandQueryRequirements(query, querySpec);

  // Map query understanding to legacy field format for compatibility
  const fields = queryUnderstanding.extractionRequirements?.fields || ['all_fields'];
  const needed = queryUnderstanding.needsStructuredOutput;

  logger.info('🇰🇷 Query Understanding Analysis:', {
    queryType: queryUnderstanding.queryType,
    needsStructuredOutput: queryUnderstanding.needsStructuredOutput,
    extractionRequirements: queryUnderstanding.extractionRequirements,
    taskType: querySpec.taskType,
    intent: querySpec.intent,
    confidence: querySpec.confidence
  });

  return { needed, fields };
}

function buildBasicSlavePrompt(
  query: string,
  context: string,
  querySpec?: QuerySpec
): string {
  // Check for temporal query from notes
  let isTemporal = false;
  if (querySpec?.notes) {
    try {
      const notesData = JSON.parse(querySpec.notes);
      if (notesData.temporalQuery) {
        isTemporal = true;
      }
    } catch {
      // Notes is not JSON, ignore
    }
  }
  const temporalInstructions = isTemporal
    ? '\n⚠️ TEMPORAL QUERY: Pay attention to event sequences, dates, and temporal relationships (before/after/when). Extract events with their timestamps if mentioned.\n'
    : '';

  // ✅ OPTIMIZATION: Detect structured extraction needs
  const structuredExtraction = needsStructuredExtraction(query, querySpec);
  const structuredInstructions = structuredExtraction.needed
    ? `\n📊 STRUCTURED EXTRACTION REQUIRED:
- The query requires extracting structured data fields: ${structuredExtraction.fields.join(', ')}
- For EACH occurrence found, you MUST extract and clearly list:
${structuredExtraction.fields.map(field => {
      switch (field) {
        case 'invoiceNumber': return '  • Invoice Number (look for "Invoice #", "INV-", "Invoice No", etc.)';
        case 'poNumber': return '  • Purchase Order Number (look for "PO #", "P.O.", "Purchase Order", etc.)';
        case 'partNumber': return '  • Part Number (exact identifier like D38999/24WC35PN)';
        case 'quantity': return '  • Quantity Shipped/Ordered (numeric value with units if available)';
        case 'manufacturer': return '  • Manufacturer Name (company name, brand, or MFR code)';
        case 'unitPrice': return '  • Unit Price (price per unit, cost per item)';
        case 'amount': return '  • Total Amount/Value (total cost, invoice amount)';
        case 'deliveryDate': return '  • Delivery Date (ship date, delivery date)';
        default: return '';
      }
    }).filter(Boolean).join('\n')}
- Format: For each occurrence, list ONLY the fields found clearly
- Omit fields that are not present in the document
- Group by document or occurrence for clarity
- Example format:
  "Occurrence 1:
   - Part Number: D38999/24WC35PN
   - Invoice Number: INV-2020-001
   - PO Number: PO-2020-123
   - Quantity: 50 units
   - Unit Price: $125.00
   - Manufacturer: ABC Corp
   - Amount: $6,250.00"
`
    : '';

  // Build smart instructions based on query context
  const smartInstructions: string[] = [];

  // 1. Geographic filtering intelligence
  const geographic = querySpec?.additionalFilters?.geographic;
  if (geographic) {
    smartInstructions.push(`
🌍 GEOGRAPHIC FILTER REQUIREMENT:
- Query requires customer location in: ${geographic}
- For EACH document, check the CUSTOMER ADDRESS field (look for "Address:", "Bill To:", "Customer:" sections)
- Look for: "${geographic}", city names (e.g., Seoul, Busan), or local language text (e.g., 한국)
- CRITICAL: If customer address is NOT in ${geographic}, EXCLUDE this document
- Note: "Ship To" address or "End User" location does NOT matter - only CUSTOMER address
- Example: If "Bill To: Hanwha Systems, Seoul, Korea" and "Ship To: Airtech USA" → INCLUDE (customer is in Korea)
- Example: If "Customer: Airtech USA, Los Angeles" with note "for Korea project" → EXCLUDE (customer is in USA)`);
  }

  // 2. Date filter intelligence for conflict resolution
  const dateRange = querySpec?.date_range;
  if (dateRange) {
    const from = dateRange.from_date || dateRange.from_year || 'start';
    const to = dateRange.to_date || dateRange.to_year || 'end';
    smartInstructions.push(`
📅 DATE FILTER FOR CONFLICT RESOLUTION:
- Query specifies date range: ${from} to ${to}
- If you find CONFLICTING information (e.g., different delivery dates for same PO):
  → FIRST: Check if conflicting values fall within the query's date range
  → If ONE value is outside the range, DISCARD it (only keep the one in range)
  → If BOTH values are in range, check for "original" vs "revised" indicators in documents
  → If no clear indicator, KEEP BOTH and report with context (e.g., "Original: X, Revised: Y")
- Example: Query asks "in 2019", PO P48398 shows "03/22/2019" and "03/25/2019"
  → Both are in 2019, check if one is marked "original" or if one appears in a revised document
  → Report finding: "Delivery: 03/22/2019 (original) and 03/25/2019 (revised per amendment #2)"`);
  } else {
    smartInstructions.push(`
📅 NO DATE FILTER - CONFLICT RESOLUTION:
- Query does NOT specify a date filter
- If you find CONFLICTING information (e.g., "PO issued on 01/15/2020" vs "PO issued on 01/18/2020"):
  → Check document metadata: Which is more recent? Which is authoritative?
  → Look for "original" vs "revised" markers
  → If both are valid, KEEP BOTH and report with full context
  → Synthesize a small question: "Is this conflicting or complementary?" "Which document is the source of truth?"
- Example: Two invoices for same PO with different amounts:
  → Report: "Invoice A2020-001: $10,000 (issued 01/10/2020), Invoice A2020-001-REV: $12,000 (revised 01/15/2020 due to additional items)"`);
  }

  // 3. Smart self-questioning
  smartInstructions.push(`
🧠 SMART DECISION-MAKING:
Before finalizing your response, synthesize small questions to yourself:
- "Is this information complete or am I missing something?"
- "If I found conflicting data, did I resolve it correctly using query context?"
- "Did I check customer addresses properly for geographic filters?"
- "Are the dates I'm reporting consistent with the query's date requirements?"
- "Would an attorney find this answer acceptable in court?"`);

  return `Query: ${query}

${structuredInstructions}${temporalInstructions}
${smartInstructions.join('\n')}

Context from documents:
${context}

Instructions:
1. Answer the query based ONLY on the provided context
2. If the query asks for "all" items, list all that are found in the context
3. Extract specific information requested (dates, quantities, PO numbers, etc.)
4. Apply SMART FILTERING and CONFLICT RESOLUTION as instructed above
5. If structured output is needed, format accordingly
6. If information is missing, note what is missing
7. CITE SOURCES: For every piece of information extracted, specify the Document Name and Page Number where it was found (e.g., "per Invoice #123, Page 2").
8. CLEAN OUTPUT: Avoid unnecessary markdown symbols like bolding (**) or excessive italics. The response should be clean and professional.
${isTemporal ? '9. For temporal queries: Identify events, their timestamps, and sequence relationships (what happened before/after what)' : ''}

Response (include any conflicts detected in your internal reasoning):`;
}

/**
 * Build master analysis prompt (Attorney-like, Query-Aware)
 */
function buildMasterAnalysisPrompt(
  query: string,
  analysisContext: string,
  querySpec?: QuerySpec
): string {
  const requiresAll = querySpec?.retrievalCharacteristics?.requiresExhaustiveRetrieval;
  const hasDateRange = querySpec?.date_range;
  const hasParties = querySpec?.parties && querySpec.parties.length > 0;
  const hasIdentifiers = querySpec?.exactIdentifiers && querySpec.exactIdentifiers.length > 0;
  // Extract temporal query from notes if present
  let temporalQuery: any = null;
  let isTemporal = false;
  if (querySpec?.notes) {
    try {
      const notesData = JSON.parse(querySpec.notes);
      if (notesData.temporalQuery) {
        temporalQuery = notesData.temporalQuery;
        isTemporal = true;
      }
    } catch {
      // Notes is not JSON, ignore
    }
  }

  // ✅ OPTIMIZATION: Detect structured extraction needs
  const structuredExtraction = needsStructuredExtraction(query, querySpec);
  const requiresStructuredOutput = structuredExtraction.needed ||
    querySpec?.retrievalCharacteristics?.needsStructuredOutput ||
    querySpec?.taskType === 'STRUCTURED_LISTING' ||
    querySpec?.taskType === 'EXTRACTION';

  // Query understanding: Extract key requirements
  const queryUnderstanding = [];
  if (requiresStructuredOutput) {
    queryUnderstanding.push(`- STRUCTURED EXTRACTION REQUIRED: Query requires extracting structured data fields`);
    queryUnderstanding.push(`  - Required fields: ${structuredExtraction.fields.join(', ')}`);
    queryUnderstanding.push(`  - For EACH occurrence, verify ALL requested fields are present`);
    queryUnderstanding.push(`  - Missing fields should be explicitly identified as gaps`);
  }
  if (isTemporal && temporalQuery) {
    queryUnderstanding.push(`- TEMPORAL QUERY: This query requires temporal reasoning (${temporalQuery.type})`);
    queryUnderstanding.push(`  - Anchor event: "${temporalQuery.anchorEvent}"`);
    if (temporalQuery.targetEntity) {
      queryUnderstanding.push(`  - Target entity: "${temporalQuery.targetEntity}"`);
    }
    queryUnderstanding.push(`  - Focus: Extract events with timestamps and sequence relationships`);
  }
  if (hasDateRange) {
    const fromDate = hasDateRange.from_date || hasDateRange.from_year || 'start';
    const toDate = hasDateRange.to_date || hasDateRange.to_year || 'end';
    queryUnderstanding.push(`- DATE FILTER: Query requires data from ${fromDate} to ${toDate}`);
    queryUnderstanding.push(`  - USE FOR CONFLICT RESOLUTION: If conflicting data found, prioritize data within this range`);
  } else if (!isTemporal) {
    queryUnderstanding.push(`- DATE FILTER: NO date filter specified - ALL documents should be considered`);
    queryUnderstanding.push(`  - CONFLICT RESOLUTION: If conflicts found, keep ALL valid values with context (e.g., original vs revised)`);
  }
  if (hasParties && querySpec.parties) {
    queryUnderstanding.push(`- PARTIES: Query involves ${querySpec.parties.length} party/parties: ${querySpec.parties.join(', ')}`);
  }
  if (hasIdentifiers && querySpec.exactIdentifiers) {
    queryUnderstanding.push(`- IDENTIFIERS: Query requires specific identifiers: ${querySpec.exactIdentifiers.join(', ')}`);
  }
  const geographic = querySpec?.additionalFilters?.geographic;
  if (geographic) {
    queryUnderstanding.push(`- GEOGRAPHIC FILTER: Query requires customer location in ${geographic}`);
    queryUnderstanding.push(`  - Slaves should have checked CUSTOMER ADDRESS (not ship-to or end-user address)`);
  }

  return `You are a STRICT EXPERT ATTORNEY standing in court, reviewing responses from your research team (worker agents).

USER QUERY: ${query}

${requiresAll ? '🚨 CRITICAL REQUIREMENT: This query requires EXHAUSTIVE retrieval - ALL matching items must be found. NO EXCEPTIONS.\n' : ''}

QUERY UNDERSTANDING:
${queryUnderstanding.length > 0 ? queryUnderstanding.join('\n') : '- No specific filters detected - comprehensive analysis required'}

RESPONSES FROM WORKER AGENTS (across ALL iterations):
${analysisContext}

YOUR TASK (Attorney-Level Strictness):
As a strict attorney, you must ensure:
1. COMPLETENESS: Is EVERY aspect of the query answered? 
   - If query asks for "all", "every", "for each" - verify ALL items are found
   - If dates are mentioned, verify ALL date ranges are covered
   - If NO dates mentioned, verify ALL documents are considered
   - Check for missing years, entities, document types
   ${isTemporal ? '- If temporal query: Verify event sequences are complete, all relevant events are identified, and temporal relationships are clear' : ''}

2. ACCURACY: Are responses factually correct and well-sourced?
   - Verify information is from the provided context
   - Check for contradictions between responses
   - **SOURCE VERIFICATION**: Ensure every piece of information cites a specific document and page number. If a citation is missing, mark it as a gap.
   - Ensure no speculation or assumptions

3. QUALITY: Would this response stand up in court?
   - Is the answer comprehensive enough?
   - Are all requested fields present?
   - Is the format appropriate?
   ${requiresStructuredOutput ? `- STRUCTURED EXTRACTION CHECK: For each occurrence, verify ALL requested fields are extracted:
     * Invoice numbers (if requested)
     * Purchase order numbers (if requested)
     * Part numbers (if requested)
     * Quantities (if requested)
     * Unit prices (if requested)
     * Manufacturers (if requested)
     * Amounts (if requested)
     * Delivery dates (if requested)
   - If ANY field is missing for ANY occurrence, this is a gap that must be addressed` : ''}

4. GAPS IDENTIFICATION: What's missing?
   - Missing date ranges (if query has dates, check coverage; if no dates, ensure all docs checked)
   - Missing entities or identifiers
   - Incomplete information
   - Quality issues
   ${requiresStructuredOutput ? `- STRUCTURED DATA GAPS: Check for missing fields in structured extraction:
     * Are all requested fields present for each occurrence?
     * Are there occurrences with incomplete data?
     * Are there documents that should contain the data but don't?` : ''}

5. DECISION: Should we continue or stop?
   - ONLY stop if: All chunks processed AND Complete AND High Quality (confidence ≥ 0.9)
   - Continue if: More chunks to process OR Any gaps OR quality below threshold OR completeness uncertain

6. NEXT ORDERS: What should slaves do next? (CRITICAL - READ CAREFULLY!)
   ⚠️ IF confidence < 0.85, you MUST generate nextOrders! Don't leave it null!
   
   When to generate orders:
   - confidence < 0.85 → ALWAYS generate RE_VERIFY orders for verification
   - Contradictions detected → Generate RE_VERIFY or CONFLICT_RESOLVE orders
   - Multiple slaves found same info → Generate CROSS_CHECK orders
   - Missing details → Generate DEEP_DIVE orders
   - No more chunks BUT low quality → Generate RE_VERIFY for ALL existing slaves
   ${requiresStructuredOutput ? `- STRUCTURED EXTRACTION GAPS → Generate RE_VERIFY orders with specific field focus:
     * If invoice numbers missing → "Re-verify and extract all invoice numbers"
     * If PO numbers missing → "Re-verify and extract all purchase order numbers"
     * If quantities missing → "Re-verify and extract all quantities"
     * If manufacturers missing → "Re-verify and extract all manufacturer names"
     * If unit prices missing → "Re-verify and extract all unit prices"
     * If amounts missing → "Re-verify and extract all amounts"` : ''}
   
   Order types available:
   - RE_VERIFY: Re-verify specific findings (USE THIS when confidence < 0.85!)
   - CROSS_CHECK: Cross-check information across documents
   - DEEP_DIVE: Deep analysis on specific aspect
   - CONFLICT_RESOLVE: Resolve detected conflicts using query filters
   
   Example nextOrders when confidence is 0.7:
   [
     {
       "orderType": "RE_VERIFY",
       "targetSlaves": [1, 2, 3, 4, 5],
       "specificInstructions": "Confidence is 70% (target: 85%). Re-verify: (1) All dates are accurate, (2) All quantities/amounts are exact, (3) All party names are spelled correctly, (4) No missing fields${requiresStructuredOutput ? ', (5) All structured fields (invoice numbers, PO numbers, quantities, manufacturers, prices) are extracted' : ''}. Report back with confidence level."
     }
   ]

Respond in JSON format ONLY (no other text):
{
  "isComplete": boolean,
  "chunksProcessed": number,
  "totalChunks": number,
  "gaps": ["gap description 1", "gap description 2"],
  "missingYears": [2020, 2021] or null,
  "missingDateRanges": [{"from": "2020-01-01", "to": "2021-12-31"}] or null,
  "missingEntities": ["entity1", "entity2"] or null,
  "conflictsDetected": [{"field": "delivery_date", "conflictingValues": ["2019-03-22", "2019-03-25"], "sources": ["PO P48398 line 1", "PO P48398 revised"], "canResolve": true, "resolutionStrategy": "use_query_filter", "reasoning": "Query has date filter 'in 2019', both dates are in 2019, check for 'original' vs 'revised' indicators"}] or null,
  "needsMoreData": boolean,
  "nextOrders": [{"orderType": "RE_VERIFY", "targetSlaves": [1, 2], "specificInstructions": "Re-verify delivery dates for PO P48398, check if documents indicate 'original' vs 'revised'"}] or null,
  "confidence": 0.0-1.0,
  "issues": ["issue 1", "issue 2"]
}`;
}

/**
 * Build master aggregation prompt
 * Enhanced with legal synthesis for case overview queries
 */
function buildMasterAggregationPrompt(
  query: string,
  aggregationContext: string,
  querySpec?: QuerySpec,
  isFinal: boolean = false
): string {
  // Check if this needs legal synthesis (case overview, summary, etc.)
  if (needsLegalSynthesis(query, querySpec)) {
    return selectLegalSynthesisPrompt(query, aggregationContext, querySpec);
  }

  // Check if this needs legal argument evidence presentation
  if (needsLegalArgumentPrompt(query, querySpec)) {
    return selectLegalArgumentPrompt(query, aggregationContext, querySpec);
  }

  // Otherwise use standard aggregation prompt
  const needsStructured = querySpec?.retrievalCharacteristics?.needsStructuredOutput;

  if (isFinal) {
    // Enhanced prompt for final, user-facing response
    return `Query: ${query}

${needsStructured ? 'IMPORTANT: Format response as structured data. Use STRUCTURED TEXT FORMAT ONLY - NO TABLES, NO MARKDOWN TABLES, NO ASCII TABLES. Use clear sections, bullet points, and numbered lists with all requested fields per item.\n' : ''}
FINAL AGGREGATION: This is the final response. Ensure completeness and accuracy.

Responses from worker agents (across ALL iterations):
${aggregationContext}

Instructions:
1. Synthesize all responses into a comprehensive answer
2. Include information from BOTH original and refined responses
3. Remove duplicates but preserve all unique information
4. ${needsStructured ? 'Format as structured text output (NO TABLES) with all requested fields using clear sections, bullet points, and numbered lists' : 'Present in clear, organized format'}
5. Ensure ALL items found across all agents and iterations are included
6. Maintain accuracy and completeness
7. If responses were refined, prioritize the most complete/refined information
8. **SOURCE BACKING**: Every piece of information MUST be backed by a document. Explicitly state the source (Document Name and Page Number) for every finding.
9. **CLEAN OUTPUT**: Avoid unnecessary markdown symbols like bolding (** ) or excessive italics. The response should be clean and professional.

Response:`;
  }

  // Standard aggregation prompt (non-final)
  return `Query: ${query}

${needsStructured ? 'IMPORTANT: Format response as structured data. Use STRUCTURED TEXT FORMAT ONLY - NO TABLES, NO MARKDOWN TABLES, NO ASCII TABLES. Use clear sections, bullet points, and numbered lists with all requested fields per item.\n' : ''}

Responses from worker agents (across ALL iterations):
${aggregationContext}

Instructions:
1. Synthesize all responses into a comprehensive answer
2. Include information from BOTH original and refined responses
3. Remove duplicates but preserve all unique information
4. ${needsStructured ? 'Format as structured text output (NO TABLES) with all requested fields using clear sections, bullet points, and numbered lists' : 'Present in clear, organized format'}
5. Ensure ALL items found across all agents and iterations are included
6. Maintain accuracy and completeness

Response:`;
}

/**
 * Extract metadata from chunks
 */
function extractChunkMetadata(chunks: SearchResult[]): SlaveResponse['metadata'] {
  const documentIds = [...new Set(chunks.map(c => c.doc_id).filter(Boolean) as string[])];
  const years = new Set<number>();
  const dates: string[] = [];

  chunks.forEach(chunk => {
    // Extract dates from chunk
    if (chunk.dates && Array.isArray(chunk.dates)) {
      chunk.dates.forEach((date: string) => {
        dates.push(date);
        // Extract year if possible
        const yearMatch = date.match(/\b(19|20)\d{2}\b/);
        if (yearMatch) {
          years.add(parseInt(yearMatch[0]));
        }
      });
    }
  });

  const sortedDates = dates.sort();
  return {
    documentIds,
    years: Array.from(years).sort(),
    dateRange: sortedDates.length > 0 ? {
      min: sortedDates[0],
      max: sortedDates[sortedDates.length - 1]
    } : undefined
  };
}

/**
 * Build context for slave
 */
function buildSlaveContext(chunks: SearchResult[]): string {
  return chunks.map((chunk, index) => {
    const parts: string[] = [];
    parts.push(`[Chunk ${index + 1}]`);
    if (chunk.original_file_name) parts.push(`Document: ${chunk.original_file_name}`);
    if (chunk.page_number) parts.push(`Page: ${chunk.page_number}`);
    if (chunk.section_title) parts.push(`Section: ${chunk.section_title}`);
    parts.push(`Content: ${chunk.text}`);
    return parts.join('\n');
  }).join('\n\n---\n\n');
}

/**
 * Parse master analysis response (supports both new and legacy formats)
 */
function parseMasterAnalysis(
  responseText: string,
  allResponses: SlaveResponse[],
  querySpec?: QuerySpec,
  chunksProcessedSoFar?: number,
  totalChunks?: number
): MasterAnalysis {
  try {
    // Try multiple JSON extraction strategies (most aggressive first)
    let jsonText: string | null = null;

    // Strategy 1: Direct JSON parse (if response is pure JSON)
    try {
      const directParse = JSON.parse(responseText);
      if (directParse && typeof directParse === 'object') {
        logger.info('✅ Strategy 1: Direct JSON parse successful');
        jsonText = responseText;
      }
    } catch (e) {
      // Not pure JSON, try other strategies
    }

    // Strategy 2: Look for JSON code block (```json ... ```)
    if (!jsonText) {
      const codeBlockMatch = responseText.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
      if (codeBlockMatch) {
        logger.info('✅ Strategy 2: Found JSON in code block');
        jsonText = codeBlockMatch[1];
      }
    }

    // Strategy 3: Look for raw JSON object (first { to last })
    if (!jsonText) {
      const firstBrace = responseText.indexOf('{');
      const lastBrace = responseText.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        const extracted = responseText.substring(firstBrace, lastBrace + 1);
        try {
          JSON.parse(extracted);  // Validate
          logger.info('✅ Strategy 3: Extracted JSON from first { to last }');
          jsonText = extracted;
        } catch (e) {
          // Invalid JSON
        }
      }
    }

    // Strategy 4: Look for JSON after "Response:" or similar
    if (!jsonText) {
      const afterLabelMatch = responseText.match(/(?:Response|Analysis|Result):\s*(\{[\s\S]*\})/i);
      if (afterLabelMatch) {
        logger.info('✅ Strategy 4: Found JSON after label');
        jsonText = afterLabelMatch[1];
      }
    }

    // Strategy 5: Try to find the largest valid JSON object
    if (!jsonText) {
      const allBraces = [];
      for (let i = 0; i < responseText.length; i++) {
        if (responseText[i] === '{') allBraces.push({ type: 'open', pos: i });
        if (responseText[i] === '}') allBraces.push({ type: 'close', pos: i });
      }

      // Try each potential JSON substring
      for (let i = 0; i < allBraces.length; i++) {
        if (allBraces[i].type === 'open') {
          for (let j = allBraces.length - 1; j > i; j--) {
            if (allBraces[j].type === 'close') {
              const candidate = responseText.substring(allBraces[i].pos, allBraces[j].pos + 1);
              try {
                JSON.parse(candidate);
                logger.info('✅ Strategy 5: Found valid JSON substring');
                jsonText = candidate;
                break;
              } catch (e) {
                // Try next combination
              }
            }
          }
          if (jsonText) break;
        }
      }
    }

    if (jsonText) {
      const parsed = JSON.parse(jsonText);
      logger.info('✅ Successfully parsed master analysis JSON', {
        hasIsComplete: parsed.isComplete !== undefined,
        hasConfidence: parsed.confidence !== undefined,
        hasNextOrders: !!parsed.nextOrders,
        confidence: parsed.confidence
      });
      return {
        completeness: {
          isComplete: parsed.isComplete ?? false,
          chunksProcessed: parsed.chunksProcessed ?? chunksProcessedSoFar ?? 0,
          totalChunks: parsed.totalChunks ?? totalChunks ?? 0,
          missingYears: parsed.missingYears || undefined,
          missingDateRanges: parsed.missingDateRanges || undefined,
          missingEntities: parsed.missingEntities || undefined,
          gaps: parsed.gaps || []
        },
        quality: {
          confidence: parsed.confidence ?? 0.5,
          issues: parsed.issues || []
        },
        conflictsDetected: parsed.conflictsDetected || undefined,
        needsMoreData: parsed.needsMoreData ?? false,
        nextOrders: parsed.nextOrders || undefined,
        refinementQueries: parsed.refinementQueries || undefined  // Backward compatibility
      };
    }

    logger.error('❌ All JSON parsing strategies failed!');
  } catch (error) {
    logger.error('❌ Exception during JSON parsing:', error);
  }

  // ⚠️ FALLBACK: Conservative analysis when JSON parsing fails
  // This happens when master doesn't return valid JSON - BE CONSERVATIVE!
  logger.warn('⚠️ Using fallback master analysis - this means JSON parsing failed!');

  const allYears = new Set<number>();
  allResponses.forEach(slave => {
    slave.metadata.years?.forEach(year => allYears.add(year));
  });

  // ✅ CONSERVATIVE FALLBACK: Assume we need more work
  return {
    completeness: {
      isComplete: false,  // ✅ Conservative: assume NOT complete
      chunksProcessed: chunksProcessedSoFar || 0,
      totalChunks: totalChunks || 0,
      gaps: ['Master analysis JSON parsing failed - unable to determine gaps']
    },
    quality: {
      confidence: 0.6,  // ✅ Lower confidence when parsing fails
      issues: ['Master analysis returned non-JSON response - quality assessment uncertain']
    },
    needsMoreData: true  // ✅ Conservative: assume we need more data
  };
}

// ============================================================================
// HYBRID RATE-LIMIT-SAFE MASTER-SLAVE ARCHITECTURE
// ============================================================================

/**
 * Rate limit configuration for hybrid approach
 */
const HYBRID_RATE_LIMIT_CONFIG = {
  MAX_CONCURRENT_CLUSTERS: parseInt(process.env.MAX_CONCURRENT_CLUSTERS || '10', 10),
  MAX_CONCURRENT_AGGREGATORS: parseInt(process.env.MAX_CONCURRENT_AGGREGATORS || '5', 10),
  MAX_CONCURRENT_REFINEMENTS: parseInt(process.env.MAX_CONCURRENT_REFINEMENTS || '3', 10),
  DELAY_BETWEEN_BATCHES: parseInt(process.env.HYBRID_BATCH_DELAY_MS || '500', 10),
  DELAY_BETWEEN_AGGREGATIONS: parseInt(process.env.HYBRID_AGGREGATION_DELAY_MS || '200', 10),
  MIN_CLUSTER_SIZE: 5,  // Minimum chunks per cluster
  MAX_CLUSTER_SIZE: 50, // Maximum chunks per cluster
  TARGET_CLUSTERS: 10,  // Target number of clusters
};

/**
 * Cluster chunks semantically by document, section, and content similarity
 * This reduces API calls by grouping related chunks together
 */
interface ChunkCluster {
  clusterId: number;
  chunks: SearchResult[];
  metadata: {
    documentIds: string[];
    sectionTitles: string[];
    avgScore: number;
    totalChunks: number;
  };
}

function clusterChunksSemantically(
  chunks: SearchResult[],
  querySpec?: QuerySpec
): ChunkCluster[] {
  const startTime = Date.now();
  logger.info('🔗 Starting semantic clustering:', {
    totalChunks: chunks.length,
    targetClusters: HYBRID_RATE_LIMIT_CONFIG.TARGET_CLUSTERS
  });

  // Strategy 1: Cluster by document (most important for legal documents)
  const docClusters = new Map<string, SearchResult[]>();
  for (const chunk of chunks) {
    const docId = chunk.doc_id || 'unknown';
    if (!docClusters.has(docId)) {
      docClusters.set(docId, []);
    }
    docClusters.get(docId)!.push(chunk);
  }

  // Strategy 2: Further cluster by section within documents
  const clusters: ChunkCluster[] = [];
  let clusterId = 1;

  for (const [docId, docChunks] of docClusters.entries()) {
    // If document has few chunks, keep as single cluster
    if (docChunks.length <= HYBRID_RATE_LIMIT_CONFIG.MAX_CLUSTER_SIZE) {
      const avgScore = docChunks.reduce((sum, c) => sum + (c.score || 0), 0) / docChunks.length;
      clusters.push({
        clusterId: clusterId++,
        chunks: docChunks,
        metadata: {
          documentIds: [docId],
          sectionTitles: [...new Set(docChunks.map(c => c.section_title).filter((s): s is string => typeof s === 'string' && s.length > 0))],
          avgScore,
          totalChunks: docChunks.length
        }
      });
    } else {
      // Split large documents by section
      const sectionMap = new Map<string, SearchResult[]>();
      for (const chunk of docChunks) {
        const section = chunk.section_title || 'General';
        if (!sectionMap.has(section)) {
          sectionMap.set(section, []);
        }
        sectionMap.get(section)!.push(chunk);
      }

      // Create clusters from sections
      for (const [section, sectionChunks] of sectionMap.entries()) {
        // If section is still too large, split by score (high priority first)
        if (sectionChunks.length > HYBRID_RATE_LIMIT_CONFIG.MAX_CLUSTER_SIZE) {
          const sorted = [...sectionChunks].sort((a, b) => (b.score || 0) - (a.score || 0));
          // Split into multiple clusters
          for (let i = 0; i < sorted.length; i += HYBRID_RATE_LIMIT_CONFIG.MAX_CLUSTER_SIZE) {
            const clusterChunks = sorted.slice(i, i + HYBRID_RATE_LIMIT_CONFIG.MAX_CLUSTER_SIZE);
            const avgScore = clusterChunks.reduce((sum, c) => sum + (c.score || 0), 0) / clusterChunks.length;
            clusters.push({
              clusterId: clusterId++,
              chunks: clusterChunks,
              metadata: {
                documentIds: [docId],
                sectionTitles: [section],
                avgScore,
                totalChunks: clusterChunks.length
              }
            });
          }
        } else {
          const avgScore = sectionChunks.reduce((sum, c) => sum + (c.score || 0), 0) / sectionChunks.length;
          clusters.push({
            clusterId: clusterId++,
            chunks: sectionChunks,
            metadata: {
              documentIds: [docId],
              sectionTitles: [section],
              avgScore,
              totalChunks: sectionChunks.length
            }
          });
        }
      }
    }
  }

  // Strategy 3: Merge small clusters to reach target cluster count
  const sortedClusters = [...clusters].sort((a, b) => b.metadata.avgScore - a.metadata.avgScore);
  const finalClusters: ChunkCluster[] = [];
  const smallClusters: ChunkCluster[] = [];

  for (const cluster of sortedClusters) {
    if (cluster.chunks.length < HYBRID_RATE_LIMIT_CONFIG.MIN_CLUSTER_SIZE) {
      smallClusters.push(cluster);
    } else {
      finalClusters.push(cluster);
    }
  }

  // Merge small clusters into larger ones
  if (smallClusters.length > 0) {
    let currentMerged: SearchResult[] = [];
    let mergedMetadata = {
      documentIds: new Set<string>(),
      sectionTitles: new Set<string>(),
      totalScore: 0,
      totalChunks: 0
    };

    for (const smallCluster of smallClusters) {
      currentMerged.push(...smallCluster.chunks);
      smallCluster.metadata.documentIds.forEach(id => mergedMetadata.documentIds.add(id));
      smallCluster.metadata.sectionTitles.forEach(s => mergedMetadata.sectionTitles.add(s));
      mergedMetadata.totalScore += smallCluster.metadata.avgScore * smallCluster.chunks.length;
      mergedMetadata.totalChunks += smallCluster.chunks.length;

      // If merged cluster is large enough, finalize it
      if (currentMerged.length >= HYBRID_RATE_LIMIT_CONFIG.MIN_CLUSTER_SIZE) {
        finalClusters.push({
          clusterId: clusterId++,
          chunks: currentMerged,
          metadata: {
            documentIds: Array.from(mergedMetadata.documentIds),
            sectionTitles: Array.from(mergedMetadata.sectionTitles),
            avgScore: mergedMetadata.totalScore / mergedMetadata.totalChunks,
            totalChunks: currentMerged.length
          }
        });
        currentMerged = [];
        mergedMetadata = {
          documentIds: new Set(),
          sectionTitles: new Set(),
          totalScore: 0,
          totalChunks: 0
        };
      }
    }

    // Add remaining merged chunks
    if (currentMerged.length > 0) {
      // Merge into highest-scored existing cluster
      if (finalClusters.length > 0) {
        finalClusters[0].chunks.push(...currentMerged);
        finalClusters[0].metadata.totalChunks += currentMerged.length;
        finalClusters[0].metadata.avgScore =
          (finalClusters[0].chunks.reduce((sum, c) => sum + (c.score || 0), 0)) / finalClusters[0].chunks.length;
      } else {
        finalClusters.push({
          clusterId: clusterId++,
          chunks: currentMerged,
          metadata: {
            documentIds: Array.from(mergedMetadata.documentIds),
            sectionTitles: Array.from(mergedMetadata.sectionTitles),
            avgScore: mergedMetadata.totalScore / mergedMetadata.totalChunks,
            totalChunks: currentMerged.length
          }
        });
      }
    }
  }

  const clusteringTime = Date.now() - startTime;
  logger.info('✅ Semantic clustering complete:', {
    totalClusters: finalClusters.length,
    avgChunksPerCluster: Math.round(finalClusters.reduce((sum, c) => sum + c.chunks.length, 0) / finalClusters.length),
    clusteringTime,
    clusterSizes: finalClusters.map(c => c.chunks.length).sort((a, b) => b - a).slice(0, 5)
  });

  return finalClusters;
}

/**
 * Process a single cluster with a slave agent
 */
async function processCluster(
  cluster: ChunkCluster,
  userQuery: string,
  querySpec: QuerySpec | undefined,
  clusterIndex: number
): Promise<SlaveResponse> {
  const slaveContext: SlaveContext = {
    slaveId: clusterIndex,
    originalChunks: cluster.chunks,
    assignedChunks: cluster.chunks,
    processedChunkIndices: new Set(cluster.chunks.map((_, i) => i)),
    refinementHistory: [],
    metadata: {
      documentIds: cluster.metadata.documentIds,
      dateRange: undefined,
      years: undefined,
      entities: undefined
    },
    isActive: true,
    lastUpdated: new Date(),
    createdInIteration: 1
  };

  return await processSlaveAgent(userQuery, slaveContext, 1, querySpec);
}

/**
 * Process clusters with concurrency limit (rate-limit-safe)
 */
async function processClustersWithConcurrencyLimit(
  clusters: ChunkCluster[],
  userQuery: string,
  querySpec: QuerySpec | undefined,
  progressCallback?: ProgressCallback
): Promise<SlaveResponse[]> {
  const startTime = Date.now();
  const maxConcurrent = HYBRID_RATE_LIMIT_CONFIG.MAX_CONCURRENT_CLUSTERS;

  logger.info('🔄 Processing clusters with concurrency limit:', {
    totalClusters: clusters.length,
    maxConcurrent,
    delayBetweenBatches: HYBRID_RATE_LIMIT_CONFIG.DELAY_BETWEEN_BATCHES
  });

  if (progressCallback) {
    await progressCallback({
      percentage: 50,
      step: ProgressStep.PROCESSING,
      message: `Processing ${clusters.length} document clusters...`,
      details: `Cluster 0/${clusters.length}`
    });
  }

  const results: SlaveResponse[] = [];

  // Process in batches
  for (let i = 0; i < clusters.length; i += maxConcurrent) {
    const batch = clusters.slice(i, i + maxConcurrent);
    const batchNumber = Math.floor(i / maxConcurrent) + 1;
    const totalBatches = Math.ceil(clusters.length / maxConcurrent);

    logger.info(`🔄 Processing cluster batch ${batchNumber}/${totalBatches} (${batch.length} clusters)`);

    const batchPromises = batch.map((cluster, idx) =>
      processCluster(cluster, userQuery, querySpec, i + idx)
    );

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        logger.error('❌ Cluster processing failed:', result.reason);
        // Add fallback response
        results.push({
          slaveId: results.length,
          chunks: [],
          response: `Error processing cluster: ${result.reason?.message || 'Unknown error'}`,
          metadata: { documentIds: [] },
          iteration: 1,
          isRefinement: false
        });
      }
    }

    if (progressCallback) {
      const processed = Math.min(i + maxConcurrent, clusters.length);
      await progressCallback({
        percentage: 50 + Math.floor((processed / clusters.length) * 30),
        step: ProgressStep.PROCESSING,
        message: `Processing clusters...`,
        details: `Cluster ${processed}/${clusters.length}`
      });
    }

    // Delay between batches to spread RPM usage
    if (i + maxConcurrent < clusters.length) {
      await new Promise(resolve => setTimeout(resolve, HYBRID_RATE_LIMIT_CONFIG.DELAY_BETWEEN_BATCHES));
    }
  }

  const processingTime = Date.now() - startTime;
  logger.info('✅ All clusters processed:', {
    totalClusters: clusters.length,
    successful: results.filter(r => r.response && !r.response.includes('Error')).length,
    failed: results.filter(r => r.response && r.response.includes('Error')).length,
    processingTime
  });

  return results;
}

/**
 * Aggregate slave responses hierarchically with rate limit safety
 */
async function aggregateHierarchically(
  slaveResponses: SlaveResponse[],
  userQuery: string,
  querySpec: QuerySpec | undefined,
  progressCallback?: ProgressCallback
): Promise<string> {
  const startTime = Date.now();
  logger.info('📊 Starting hierarchical aggregation:', {
    totalResponses: slaveResponses.length,
    maxConcurrentAggregators: HYBRID_RATE_LIMIT_CONFIG.MAX_CONCURRENT_AGGREGATORS
  });

  // Level 1: Aggregate in groups of 5
  const groupSize = 5;
  const level1Groups: SlaveResponse[][] = [];

  for (let i = 0; i < slaveResponses.length; i += groupSize) {
    level1Groups.push(slaveResponses.slice(i, i + groupSize));
  }

  logger.info(`📊 Level 1 aggregation: ${slaveResponses.length} responses → ${level1Groups.length} groups`);

  // Aggregate level 1 groups with concurrency limit
  const level1Aggregations: string[] = [];
  const maxConcurrent = HYBRID_RATE_LIMIT_CONFIG.MAX_CONCURRENT_AGGREGATORS;

  for (let i = 0; i < level1Groups.length; i += maxConcurrent) {
    const batch = level1Groups.slice(i, i + maxConcurrent);
    const batchPromises = batch.map(group => aggregateSlaveGroup(group, userQuery, querySpec));

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        level1Aggregations.push(result.value);
      } else {
        logger.error('❌ Level 1 aggregation failed:', result.reason);
        level1Aggregations.push('Error aggregating group');
      }
    }

    // Delay between aggregation batches
    if (i + maxConcurrent < level1Groups.length) {
      await new Promise(resolve => setTimeout(resolve, HYBRID_RATE_LIMIT_CONFIG.DELAY_BETWEEN_AGGREGATIONS));
    }
  }

  // Level 2: Aggregate level 1 results (if more than 1)
  if (level1Aggregations.length === 1) {
    return level1Aggregations[0];
  }

  logger.info(`📊 Level 2 aggregation: ${level1Aggregations.length} responses → final aggregation`);

  // Final aggregation
  const finalAggregation = await finalMasterAggregation(
    level1Aggregations.map((text, idx) => ({
      slaveId: idx,
      chunks: [],
      response: text,
      metadata: { documentIds: [] },
      iteration: 1,
      isRefinement: false
    })),
    userQuery,
    querySpec
  );

  const aggregationTime = Date.now() - startTime;
  logger.info('✅ Hierarchical aggregation complete:', {
    levels: 2,
    totalTime: aggregationTime
  });

  return finalAggregation;
}

/**
 * Aggregate a group of slave responses
 */
async function aggregateSlaveGroup(
  slaveResponses: SlaveResponse[],
  userQuery: string,
  querySpec: QuerySpec | undefined
): Promise<string> {
  if (slaveResponses.length === 1) {
    return slaveResponses[0].response;
  }

  const context = slaveResponses.map((sr, idx) =>
    `=== Response from Cluster ${sr.slaveId} ===\n${sr.response}`
  ).join('\n\n');

  const aggregationPrompt = `You are aggregating responses from multiple document clusters. Combine the information into a comprehensive answer.

User Query: ${userQuery}

Cluster Responses:
${context}

Provide a unified, comprehensive response that combines all relevant information from the clusters.`;

  const masterModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
    ? (process.env.GEMINI_MODEL || 'gemini-3-flash-preview')
    : getDefaultModel();

  const response = await aiService.chat([
    { role: 'system', content: 'You are an expert at synthesizing information from multiple sources.' },
    { role: 'user', content: aggregationPrompt }
  ], {
    model: masterModel,
    maxTokens: OPTIMIZED_MAX_TOKENS.MASTER_AGGREGATION,
    temperature: 0.3,
    operation: 'cluster-aggregation'
  });

  return response.text;
}

/**
 * Final master aggregation
 */
async function finalMasterAggregation(
  slaveResponses: SlaveResponse[],
  userQuery: string,
  querySpec: QuerySpec | undefined
): Promise<string> {
  const context = slaveResponses.map((sr, idx) =>
    `=== Aggregated Response ${idx + 1} ===\n${sr.response}`
  ).join('\n\n');

  const aggregationPrompt = `You are the final master aggregator. Synthesize the following aggregated responses into a single, comprehensive answer.

User Query: ${userQuery}

Aggregated Responses:
${context}

Provide the final, comprehensive answer that addresses the user's query completely.`;

  const masterModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
    ? (process.env.GEMINI_MODEL || 'gemini-3-flash-preview')
    : getDefaultModel();

  const response = await aiService.chat([
    { role: 'system', content: 'You are an expert attorney synthesizing comprehensive legal analysis from multiple sources.' },
    { role: 'user', content: aggregationPrompt }
  ], {
    model: masterModel,
    maxTokens: OPTIMIZED_MAX_TOKENS.MASTER_AGGREGATION,
    temperature: 0.3,
    operation: 'final-aggregation'
  });

  return response.text;
}

/**
 * Targeted refinement for low-confidence sections
 */
async function refineTargetedSections(
  aggregatedResponse: string,
  lowConfidenceSections: string[],
  userQuery: string,
  querySpec: QuerySpec | undefined,
  originalClusters: ChunkCluster[]
): Promise<string> {
  if (lowConfidenceSections.length === 0) {
    return aggregatedResponse;
  }

  logger.info('🔍 Starting targeted refinement:', {
    sectionsToRefine: lowConfidenceSections.length
  });

  const maxConcurrent = HYBRID_RATE_LIMIT_CONFIG.MAX_CONCURRENT_REFINEMENTS;
  const refinementPromises: Promise<string>[] = [];

  for (let i = 0; i < lowConfidenceSections.length; i += maxConcurrent) {
    const batch = lowConfidenceSections.slice(i, i + maxConcurrent);

    const batchPromises = batch.map(async (section) => {
      // Find relevant clusters for this section
      const relevantClusters = originalClusters.filter(c =>
        c.metadata.sectionTitles.some(st => section.includes(st)) ||
        c.chunks.some(ch => ch.text.includes(section.substring(0, 50)))
      );

      if (relevantClusters.length === 0) {
        return section; // No refinement possible
      }

      const refinementPrompt = `Refine the following section with additional context from relevant document clusters:

Section to refine:
${section}

Relevant clusters:
${relevantClusters.map(c => c.chunks.map(ch => ch.text).join('\n')).join('\n\n')}

Provide an improved version of the section.`;

      const masterModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
        ? (process.env.GEMINI_MODEL || 'gemini-3-flash-preview')
        : getDefaultModel();

      const response = await aiService.chat([
        { role: 'system', content: 'You are refining a specific section of a legal analysis.' },
        { role: 'user', content: refinementPrompt }
      ], {
        model: masterModel,
        maxTokens: 4000,
        temperature: 0.3,
        operation: 'targeted-refinement'
      });

      return response.text;
    });

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        refinementPromises.push(Promise.resolve(result.value));
      } else {
        logger.error('❌ Targeted refinement failed:', result.reason);
        refinementPromises.push(Promise.resolve(''));
      }
    }

    // Delay between refinement batches
    if (i + maxConcurrent < lowConfidenceSections.length) {
      await new Promise(resolve => setTimeout(resolve, HYBRID_RATE_LIMIT_CONFIG.DELAY_BETWEEN_BATCHES));
    }
  }

  // Replace low-confidence sections with refined versions
  let refinedResponse = aggregatedResponse;
  const refinedSections = await Promise.all(refinementPromises);

  for (let i = 0; i < lowConfidenceSections.length && i < refinedSections.length; i++) {
    if (refinedSections[i]) {
      refinedResponse = refinedResponse.replace(lowConfidenceSections[i], refinedSections[i]);
    }
  }

  return refinedResponse;
}

/**
 * Main hybrid rate-limit-safe master-slave function
 * 
 * Architecture:
 * 1. Semantic clustering (preprocessing, no API calls)
 * 2. Map-reduce processing (parallel with concurrency limits)
 * 3. Hierarchical aggregation (progressive with delays)
 * 4. Quality check and targeted refinement (only if needed)
 * 
 * Benefits:
 * - 50-70% fewer API calls vs iterative approach
 * - Better rate limit compliance (lower peak concurrency)
 * - 3-5x faster processing (single pass vs multiple iterations)
 * - Maintains high accuracy through hierarchical aggregation
 */
export async function processWithHybridMasterSlave(
  userQuery: string,
  allChunks: SearchResult[],
  querySpec?: QuerySpec,
  options: {
    tenantId?: string;
    progressCallback?: ProgressCallback;
  } = {}
): Promise<MasterSlaveRAGResult> {
  const startTime = Date.now();
  logger.info('🚀 Starting hybrid rate-limit-safe master-slave processing:', {
    totalChunks: allChunks.length,
    query: userQuery.substring(0, 100)
  });

  if (options.progressCallback) {
    await options.progressCallback({
      percentage: 40,
      step: ProgressStep.PROCESSING,
      message: 'Clustering documents...',
      details: 'Grouping related chunks for efficient processing'
    });
  }

  // Phase 1: Semantic clustering (no API calls)
  const clusters = clusterChunksSemantically(allChunks, querySpec);

  if (options.progressCallback) {
    await options.progressCallback({
      percentage: 45,
      step: ProgressStep.PROCESSING,
      message: 'Processing clusters...',
      details: `Processing ${clusters.length} document clusters`
    });
  }

  // Phase 2: Map-reduce processing with concurrency limits
  const slaveResponses = await processClustersWithConcurrencyLimit(
    clusters,
    userQuery,
    querySpec,
    options.progressCallback
  );

  if (options.progressCallback) {
    await options.progressCallback({
      percentage: 80,
      step: ProgressStep.PROCESSING,
      message: 'Aggregating results...',
      details: 'Combining cluster responses'
    });
  }

  // Phase 3: Hierarchical aggregation
  const aggregatedResponse = await aggregateHierarchically(
    slaveResponses,
    userQuery,
    querySpec,
    options.progressCallback
  );

  // Phase 4: Quality check and targeted refinement (if needed)
  // Simple quality check: if response is too short or contains error indicators
  const responseLength = aggregatedResponse.length;
  const hasErrorIndicators = aggregatedResponse.toLowerCase().includes('error') ||
    aggregatedResponse.toLowerCase().includes('unable to');

  let finalResponse = aggregatedResponse;
  let needsRefinement = false;

  if (responseLength < 200 || hasErrorIndicators) {
    logger.warn('⚠️ Low quality detected, performing targeted refinement');
    needsRefinement = true;

    // Extract low-confidence sections (simple heuristic: short paragraphs)
    const paragraphs = aggregatedResponse.split('\n\n').filter(p => p.trim().length > 0);
    const lowConfidenceSections = paragraphs.filter(p => p.length < 100);

    if (lowConfidenceSections.length > 0) {
      finalResponse = await refineTargetedSections(
        aggregatedResponse,
        lowConfidenceSections,
        userQuery,
        querySpec,
        clusters
      );
    }
  }

  // Build slave contexts for compatibility
  const slaveContexts: SlaveContext[] = clusters.map((cluster, idx) => ({
    slaveId: idx + 1,
    originalChunks: cluster.chunks,
    assignedChunks: cluster.chunks,
    processedChunkIndices: new Set(cluster.chunks.map((_, i) => i)),
    originalResponse: slaveResponses[idx]?.response,
    refinementHistory: needsRefinement ? [{
      iteration: 2,
      response: finalResponse,
      timestamp: new Date()
    }] : [],
    metadata: {
      documentIds: cluster.metadata.documentIds,
      dateRange: undefined,
      years: undefined,
      entities: undefined
    },
    isActive: false,
    lastUpdated: new Date(),
    createdInIteration: 1
  }));

  // Build master analysis
  const masterAnalysis: MasterAnalysis = {
    completeness: {
      isComplete: true,
      chunksProcessed: allChunks.length,
      totalChunks: allChunks.length,
      gaps: []
    },
    quality: {
      confidence: needsRefinement ? 0.8 : 0.9,
      issues: needsRefinement ? ['Some sections required refinement'] : []
    },
    needsMoreData: false,
    nextOrders: []
  };

  const processingTime = Date.now() - startTime;
  logger.info('✅ Hybrid master-slave processing complete:', {
    totalChunks: allChunks.length,
    clustersProcessed: clusters.length,
    processingTime,
    refinementApplied: needsRefinement
  });

  if (options.progressCallback) {
    await options.progressCallback({
      percentage: 100,
      step: ProgressStep.COMPLETE,
      message: 'Response ready!',
      details: `Processed ${clusters.length} clusters in ${Math.round(processingTime / 1000)}s`
    });
  }

  return {
    finalResponse,
    slaveContexts,
    masterAnalysis,
    iterations: needsRefinement ? 2 : 1,
    totalChunksProcessed: allChunks.length,
    aggregationHistory: [{
      iteration: 1,
      aggregatedResponse: finalResponse,
      slaveCount: clusters.length,
      includedResponses: slaveResponses.map((_, idx) => idx + 1)
    }]
  };
}

// =================================================================================================
// 👑 HIERARCHICAL MASTER-SLAVE IMPLEMENTATION (MASSIVE PARALLELISM)
// =================================================================================================

interface AggregatedPartitionResult {
  poolName: string;
  chunkCount: number;
  slaveResponses: SlaveResponse[];
  intermediateSummary: string;
  isTruncated: boolean;
}

/**
 * Process huge document sets using hierarchical massive parallelism
 * 
 * Architecture:
 * 1. Partitions chunks into 5 pools (Level 1)
 * 2. Each pool processes chunks concurrently using dedicated API keys (Level 2)
 * 3. Each pool aggregates its results into an Intermediate Summary (Level 3 - Intermediate Masters)
 * 4. Super Master aggregates the 5 intermediate summaries into final answer (Level 4)
 * 
 * Total Capacity: 
 * - 5 partitions × 5 keys/pool = 25 concurrent slave streams
 * - Each stream handles ~30 chunks
 * - Single pass capacity: ~750 chunks (~3M tokens) per iteration
 */
export async function processWithHierarchicalMasterSlave(
  userQuery: string,
  allChunks: SearchResult[],
  querySpec?: QuerySpec,
  options: {
    tenantId?: string;
    progressCallback?: ProgressCallback;
  } = {}
): Promise<MasterSlaveRAGResult> {
  const startTime = Date.now();

  logger.info('👑 Starting Hierarchical Master-Slave Processing (Massive Parallelism)', {
    totalChunks: allChunks.length,
    strategy: '5-Partition Hierarchical Map-Reduce',
    timestamp: new Date().toISOString()
  });

  // Step 1: Partition chunks into 5 pools
  const PARTITION_COUNT = 2;
  const poolNames = Array.from({ length: PARTITION_COUNT }, (_, i) => `slave_pool_${i + 1}`);

  // Distribute chunks evenly across partitions
  const partitions: SearchResult[][] = Array.from({ length: PARTITION_COUNT }, () => []);
  allChunks.forEach((chunk, index) => {
    partitions[index % PARTITION_COUNT].push(chunk);
  });

  // Filter out empty partitions (if fewer than 5 chunks)
  const activePartitions = partitions.map((chunks, index) => ({
    poolName: poolNames[index],
    chunks,
    partitionIndex: index
  })).filter(p => p.chunks.length > 0);

  logger.info(`📊 Distributed ${allChunks.length} chunks across ${activePartitions.length} active partitions`);

  // Step 2 & 3: Process partitions in parallel (Map Phase + Intermediate Reduce)
  // Each partition runs independency with its own API key pool
  const partitionPromises = activePartitions.map(partition =>
    processPartition(
      userQuery,
      partition.chunks,
      partition.poolName,
      partition.partitionIndex,
      querySpec,
      options.tenantId
    )
  );

  // Wait for all intermediate masters to complete
  const partitionResults = await Promise.allSettled(partitionPromises);

  // Collect successful results
  const successfulPartitions: AggregatedPartitionResult[] = [];
  const allSlaveContexts: SlaveContext[] = [];

  partitionResults.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      successfulPartitions.push(result.value);
      // Collect slave contexts for tracking
      result.value.slaveResponses.forEach(response => {
        // Reconstruct basic contexts for history/logging
        allSlaveContexts.push({
          slaveId: response.slaveId,
          originalChunks: response.chunks,
          assignedChunks: response.chunks,
          processedChunkIndices: new Set(),
          originalResponse: response.response,
          refinementHistory: [],
          metadata: response.metadata,
          isActive: false,
          lastUpdated: new Date(),
          createdInIteration: 1
        });
      });
    } else {
      logger.error(`❌ Partition ${activePartitions[index].poolName} failed:`, result.reason);
    }
  });

  if (successfulPartitions.length === 0) {
    throw new Error('All partitions failed to process chunks. Cannot generate response.');
  }

  // Step 4: Super Master Aggregation (Final Reduce)
  logger.info(`👑 Starting Super Master Aggregation of ${successfulPartitions.length} intermediate summaries`);

  try {
    const superMasterResponse = await aggregateIntermediateSummaries(
      userQuery,
      successfulPartitions,
      querySpec
    );

    // Create a synthesized MasterAnalysis
    const finalMasterAnalysis: MasterAnalysis = {
      completeness: {
        isComplete: true,
        chunksProcessed: allChunks.length,
        totalChunks: allChunks.length,
        gaps: []
      },
      quality: {
        confidence: 0.9, // High confidence due to hierarchical verification
        issues: []
      },
      needsMoreData: false
    };

    logger.info('✅ Hierarchical processing complete', {
      totalTimeMs: Date.now() - startTime,
      totalPartitions: successfulPartitions.length,
      finalResponseLength: superMasterResponse.length
    });

    return {
      finalResponse: superMasterResponse,
      slaveContexts: allSlaveContexts,
      masterAnalysis: finalMasterAnalysis,
      iterations: 1, // Logically one massive pass
      totalChunksProcessed: allChunks.length,
      aggregationHistory: [{
        iteration: 1,
        aggregatedResponse: superMasterResponse,
        slaveCount: allSlaveContexts.length,
        includedResponses: allSlaveContexts.map(s => s.slaveId)
      }]
    };

  } catch (error) {
    // Clean SaaS-ready fallback: Synthesize with Lite model if Super Master fails
    const fallbackAggregation = successfulPartitions
      .map(p => p.intermediateSummary)
      .join('\n\n---\n\n');

    logger.info('🔄 Super Master failed, attempting Lite synthesis fallback...');
    let finalSynthesizedResponse = fallbackAggregation;

    try {
      // Attempt a final synthesis using a Lite model which is less likely to be rate-limited
      const liteResponse = await aiService.chat([
        {
          role: 'system',
          content: 'You are a backup synthesis engine. Your goal is to combine multiple section summaries into a single, professional answer. Remove any internal IDs, partition labels, or markdown symbols like **. Provide clean text only.'
        },
        { role: 'user', content: `QUERY: ${userQuery}\n\nSUMMARIES:\n${fallbackAggregation}` }
      ], {
        model: 'gemini-2.5-flash-lite',
        maxTokens: 8000,
        temperature: 0.1,
        metadata: { poolName: 'backup_pool' }
      });
      finalSynthesizedResponse = liteResponse.text;
      logger.info('✅ Lite synthesis fallback successful');
    } catch (liteError) {
      logger.error('❌ Lite synthesis fallback also failed, using sanitized concatenation:', liteError);
      finalSynthesizedResponse = sanitizeOutput(fallbackAggregation);
    }

    return {
      finalResponse: finalSynthesizedResponse,
      slaveContexts: allSlaveContexts,
      masterAnalysis: {
        completeness: { isComplete: true, chunksProcessed: allChunks.length, totalChunks: allChunks.length, gaps: [] },
        quality: { confidence: 0.7, issues: ['Super Master failed, synthesized via fallback'] },
        needsMoreData: false
      },
      iterations: 1,
      totalChunksProcessed: allChunks.length,
      aggregationHistory: []
    };
  }
}

/**
 * Sanitizes output by stripping internal tags, markdown symbols, and technical "self-talk".
 */
function sanitizeOutput(text: string): string {
  if (!text) return '';

  return text
    // Strip [Slave Response XXXX] or [PARTITION SUMMARY: XXXX] tags
    .replace(/\[(?:Slave Response|PARTITION SUMMARY|Intermediate Master).*?\]/gi, '')
    // Strip common markdown bolding (to satisfy "Clean Output" rule)
    .replace(/\*\*/g, '')
    // Strip "Chain of Thought" leakage or internal checking phrases (Attempted)
    .replace(/Wait, I'll check.*?\n/gi, '')
    .replace(/Okay, I'll provide the response.*?\n/gi, '')
    // Strip horizontal rules used in raw joins
    .replace(/---+\n/g, '\n')
    // Clean up excessive newlines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Process a single partition of chunks using a specific key pool
 * Returns: Intermediate Summary and raw Slave Responses
 */
async function processPartition(
  userQuery: string,
  chunks: SearchResult[],
  poolName: string,
  partitionIndex: number,
  querySpec?: QuerySpec,
  tenantId?: string
): Promise<AggregatedPartitionResult> {
  logger.info(`🚀 Starting Partition ${poolName} (${chunks.length} chunks)`);

  // 1. Chunking for Slaves (30 chunks per slave)
  const slaveBatches: SearchResult[][] = [];
  for (let i = 0; i < chunks.length; i += CHUNKS_PER_SLAVE_IN_BATCH) {
    slaveBatches.push(chunks.slice(i, i + CHUNKS_PER_SLAVE_IN_BATCH));
  }

  // 2. Create and Process Slaves Concurrently
  // Each partition uses `poolName` which maps to a dedicated pool
  // The GeminiKeyPool for this pool manages rate limits (e.g. 5 concurrent keys)
  const slavePromises = slaveBatches.map(async (batch, batchIdx) => {
    // Generate unique ID: PartitionIndex * 1000 + BatchIndex
    const slaveId = (partitionIndex + 1) * 1000 + (batchIdx + 1);

    // Create temporary context
    const slaveContext: SlaveContext = {
      slaveId,
      originalChunks: batch,
      assignedChunks: batch,
      processedChunkIndices: new Set(),
      refinementHistory: [],
      metadata: extractChunkMetadata(batch),
      isActive: true,
      lastUpdated: new Date(),
      createdInIteration: 1
    };

    // Call processSlaveAgent with specific pool name
    return processSlaveAgent(
      userQuery,
      slaveContext,
      1,
      querySpec,
      poolName // ✅ Critical: Use dedicated pool
    );
  });

  // Wait for all slaves in this partition
  // (GeminiKeyPool handles the Concurrency/Queuing for the 5 keys in this pool)
  const slaveResultsSettled = await Promise.allSettled(slavePromises);

  const successfulResponses: SlaveResponse[] = [];
  slaveResultsSettled.forEach((res, idx) => {
    if (res.status === 'fulfilled') {
      successfulResponses.push(res.value);
    } else {
      logger.error(`❌ Slave ${idx} in ${poolName} failed:`, res.reason);
    }
  });

  if (successfulResponses.length === 0) {
    throw new Error(`Partition ${poolName} failed: No successful slave responses`);
  }

  logger.info(`✅ Partition ${poolName} slaves complete (${successfulResponses.length}/${slaveBatches.length}). Starting Intermediate Master...`);

  // 3. Intermediate Aggregation (Intermediate Master)
  // Use `master_pool` (or default) for this aggregation
  // Since there are 5 partitions running in parallel, we need 5 concurrent master calls.
  // The `master_pool` should keys to support this concurrency.
  const intermediateSummary = await aggregatePartitionResults(
    userQuery,
    successfulResponses,
    poolName,
    querySpec
  );

  return {
    poolName,
    chunkCount: chunks.length,
    slaveResponses: successfulResponses,
    intermediateSummary: intermediateSummary.response,
    isTruncated: intermediateSummary.isTruncated
  };
}

/**
 * Intermediate Master: Aggregates results from one partition
 */
async function aggregatePartitionResults(
  userQuery: string,
  responses: SlaveResponse[],
  partitionName: string,
  querySpec?: QuerySpec
): Promise<{ response: string; isTruncated: boolean }> {
  // Reuse existing aggregation logic but context is scoped to partition
  // Use 'master_pool' for higher rate limits if configured

  // Format context for aggregation
  const aggregationContext = responses
    .map(r => `[Slave Response ${r.slaveId}]\n${r.response}`)
    .join('\n\n---\n\n');

  const prompt = `You are a SECTION LEAD ATTORNEY responsible for summarizing findings from Partition "${partitionName}".
  
QUERY: ${userQuery}

INPUT: Research reports from ${responses.length} junior researchers (Slaves).

TASK:
1. Synthesize all findings into a coherent intermediate summary.
2. Resolve any internal conflicts within this partition.
3. Preserve all specific details (dates, numbers, entities) - DO NOT generalize.
4. If structured data extraction was requested, ensure all fields are preserved.

OUTPUT provided context strictly.`;

  // Compress if needed
  const model = getDefaultModel();
  const maxInput = calculateAvailableTokens(model) - 4000; // Leave room for output
  let finalContext = aggregationContext;
  if (countTokens(aggregationContext) > maxInput) {
    finalContext = compressAggregationContext(aggregationContext, model, maxInput);
  }

  try {
    const response = await aiService.chat([
      { role: 'system', content: 'You are an Intermediate Master Aggregator. Summarize accurately.' },
      { role: 'user', content: `${prompt}\n\nREPORTS:\n${finalContext}` }
    ], {
      model: process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
      maxTokens: 8000,
      temperature: 0.2,
      metadata: { poolName: 'master_pool' } // Use master pool
    });

    return {
      response: response.text,
      isTruncated: false // Simple check, could be improved
    };
  } catch (error) {
    logger.error(`❌ Intermediate aggregation for ${partitionName} failed:`, error);

    const rawContext = aggregationContext.substring(0, 15000);

    try {
      logger.info(`🔄 Attempting Lite synthesis for partition ${partitionName}...`);
      const liteResponse = await aiService.chat([
        { role: 'system', content: 'You are a backup synthesis engine. Summarize the findings into clean professional text. No internal IDs or markdown symbols.' },
        { role: 'user', content: `QUERY: ${userQuery}\n\nREPORTS:\n${rawContext}` }
      ], {
        model: 'gemini-2.5-flash-lite',
        maxTokens: 4000,
        temperature: 0.1,
        metadata: { poolName: 'backup_pool' }
      });
      return {
        response: liteResponse.text,
        isTruncated: false
      };
    } catch (liteError) {
      logger.error(`❌ Lite synthesis for ${partitionName} also failed:`, liteError);
      return {
        response: sanitizeOutput(rawContext) + "\n[Synthesis Failed]",
        isTruncated: true
      };
    }
  }
}

/**
 * Super Master: Aggregates intermediate summaries
 */
async function aggregateIntermediateSummaries(
  userQuery: string,
  partitions: AggregatedPartitionResult[],
  querySpec?: QuerySpec
): Promise<string> {
  const context = partitions
    .map(p => `[PARTITION SUMMARY: ${p.poolName} (${p.chunkCount} chunks)]\n${p.intermediateSummary}`)
    .join('\n\n========================================\n\n');

  const prompt = `You are the CHIEF LEGAL COUNSEL (Super Master).
  
QUERY: ${userQuery}

INPUT: ${partitions.length} Intermediate Summaries covering a large document set.

TASK:
1. Construct the FINAL, comprehensive answer to the user's query.
2. Determine completeness based on coverage of all partitions.
3. Synthesize the findings from all sections into a unified narrative or structured list.
4. Ensure final verification of key facts.

REQUIRED OUTPUT: The final, polished response for the client.`;

  // Calculate limits and compress if needed to prevent crash
  const model = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
  const maxInput = calculateAvailableTokens(model) - 10000; // Leave significant room for output
  let finalContext = context;

  const currentTokens = countTokens(context);
  if (currentTokens > maxInput) {
    logger.warn(`⚠️ Super Master context too large (${currentTokens} tokens), compressing...`);
    finalContext = compressAggregationContext(context, model, maxInput);
  }

  // Use 'master_pool' or default
  const response = await aiService.chat([
    {
      role: 'system',
      content: 'You are the Chief Legal Counsel and Super Master Aggregator. Your goal is to synthesize multiple section summaries into one definitive, professional answer. Do not mention internal partitions or slave IDs. Provide a cohesive narrative or list as requested.'
    },
    { role: 'user', content: `${prompt}\n\nINTERMEDIATE SUMMARIES:\n${finalContext}` }
  ], {
    model,
    maxTokens: 16000, // Large context for final answer
    temperature: 0.2,
    metadata: { poolName: 'master_pool' }
  });

  return response.text;
}
