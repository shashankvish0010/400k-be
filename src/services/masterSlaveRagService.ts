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
// ✅ OPTIMIZATION: Adaptive batch sizing for progressive processing
// First iteration processes 50% of chunks (or max 200), subsequent iterations use smaller batches
const getProgressiveBatchSize = (iteration: number, totalChunks: number): number => {
  if (iteration === 1) {
    // First iteration: Process 50% of chunks (or max 200) for faster initial processing
    return Math.min(200, Math.floor(totalChunks * 0.5));
  } else {
    // Subsequent iterations: Smaller batches for refinements (10% or max 50)
    return Math.min(50, Math.floor(totalChunks * 0.1));
  }
};

const PROGRESSIVE_BATCH_SIZE = 100; // Default fallback (used if getProgressiveBatchSize not used)
const CHUNKS_PER_SLAVE_IN_BATCH = 30; // 30 chunks per slave (increased from 20 to reduce slave count and improve efficiency)
const MIN_PROGRESS_PER_ITERATION = 50; // Minimum chunks to process per iteration (safety)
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
      // ✅ OPTIMIZATION: Use adaptive batch sizing
      const adaptiveBatchSize = getProgressiveBatchSize(iteration, sortedChunks.length);
      const batchSize = Math.min(adaptiveBatchSize, sortedChunks.length - chunksProcessedSoFar);
      logger.info(`📊 Using adaptive batch size: ${batchSize} (iteration ${iteration}, total: ${sortedChunks.length})`);
      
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

    // Use allSettled to ensure all slaves complete (even if some fail)
    const slaveResultsSettled = await Promise.allSettled(slavePromises);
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
            logger.warn(`⚠️ Quality stuck at ${masterAnalysis.quality.confidence} with no orders from master - generating SYNTHETIC VERIFICATION ORDERS`, {
              willProcessMoreChunks,
              chunksProcessed: chunksProcessedSoFar,
              totalChunks: sortedChunks.length
            });
            
            // Generate synthetic verification orders for existing slaves
            const syntheticOrders: MasterOrder[] = [];
            const existingSlaves = slaveContexts.filter(s => s.createdInIteration < iteration && (s.refinementHistory.length > 0 || s.originalResponse));
            
            // Order all existing slaves to verify their findings
            if (existingSlaves.length > 0) {
              syntheticOrders.push({
                orderType: 'RE_VERIFY',
                targetSlaves: existingSlaves.map(s => s.slaveId),
                specificInstructions: `Quality is at ${(masterAnalysis.quality.confidence * 100).toFixed(0)}% (target: ${(effectiveQualityThreshold * 100).toFixed(0)}%). Re-verify all findings:
1. Double-check dates, amounts, quantities, and identifiers
2. Verify party names and document references are exact
3. Look for any inconsistencies or missing details
4. Cross-reference information across your documents
5. Flag any uncertainties or conflicts you find

Report back with: (a) confirmed findings, (b) any corrections, (c) confidence level (0-100%)`
              });
              
              logger.info(`🤖 Generated RE_VERIFY order for ${existingSlaves.length} existing slaves`);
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
async function processSlaveAgent(
  userQuery: string,
  slaveContext: SlaveContext,
  iteration: number,
  querySpec?: QuerySpec
): Promise<SlaveResponse> {
  try {
    // Safety check: Ensure we have chunks
    if (!slaveContext.originalChunks || slaveContext.originalChunks.length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} has no chunks to process`);
      return {
        slaveId: slaveContext.slaveId,
        chunks: [],
        response: 'No chunks available for processing.',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

  // Build context from original chunks (always available)
  const context = buildSlaveContext(slaveContext.originalChunks);

    // Safety check: Ensure we have context
    if (!context || context.trim().length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} has empty context`);
      return {
        slaveId: slaveContext.slaveId,
        chunks: slaveContext.originalChunks,
        response: 'No context available for processing.',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

  // Create prompt for slave
  const slavePrompt = buildSlavePrompt(userQuery, context, querySpec);

  // ✅ OPTIMIZATION: Use gemini-2.5-flash for slaves to reduce rate limits
  // Slaves run in parallel (10-20+ at once), so using a less resource-intensive model
  // prevents all slaves from hitting rate limits on gemini-3-flash-preview
  const slaveModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
    ? (process.env.GEMINI_SLAVE_MODEL || 'gemini-2.5-flash')
    : getDefaultModel();

    // Get response from slave with optimized token limits
  let response = await aiService.chat([
    { role: 'system', content: 'You are a specialized document analysis agent. Analyze the provided chunks and answer the query based on the information available.' },
    { role: 'user', content: slavePrompt }
  ], {
      model: slaveModel,
      maxTokens: OPTIMIZED_MAX_TOKENS.SLAVE,
      temperature: 0.3,
      operation: 'slave-processing'
  });

    // Safety check: Ensure we have a valid response (retry with exponential backoff on empty)
    if (!response || !response.text || response.text.trim().length === 0) {
      logger.warn(`⚠️ Slave ${slaveContext.slaveId} returned empty response, retrying with backoff...`, {
        iteration,
        model: response?.model,
        usage: response?.usage,
        chunkCount: slaveContext.originalChunks.length
      });
      
      // Exponential backoff: wait 1s before retry
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      response = await aiService.chat([
        { role: 'system', content: 'You are a specialized document analysis agent. Analyze the provided chunks and answer the query based on the information available.' },
        { role: 'user', content: slavePrompt }
      ], {
        model: slaveModel,
        maxTokens: OPTIMIZED_MAX_TOKENS.SLAVE,
        temperature: 0.2,
        operation: 'slave-processing'
      });
    }

    if (!response || !response.text || response.text.trim().length === 0) {
      logger.error(`❌ Slave ${slaveContext.slaveId} returned empty response after retry`, {
        iteration,
        model: response?.model,
        usage: response?.usage,
        chunkCount: slaveContext.originalChunks.length,
        promptLength: slavePrompt.length
      });
      return {
        slaveId: slaveContext.slaveId,
        chunks: slaveContext.originalChunks,
        response: 'No response generated from analysis (empty after retry).',
        metadata: slaveContext.metadata,
        iteration,
        isRefinement: false
      };
    }

  logger.info(`✅ Slave ${slaveContext.slaveId} complete:`, {
    responseLength: response.text.length,
    documents: slaveContext.metadata.documentIds.length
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
    chunks: slaveContext.originalChunks,  // Always use original chunks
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

  // ✅ OPTIMIZATION: Use gemini-2.5-flash for slaves to reduce rate limits
  // Slaves run in parallel (10-20+ at once), so using a less resource-intensive model
  // prevents all slaves from hitting rate limits on gemini-3-flash-preview
  const slaveModel = HYBRID_MODEL_CONFIG.FORCE_GEMINI_FOR_MASTERSLAVE
    ? (process.env.GEMINI_SLAVE_MODEL || 'gemini-2.5-flash')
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

    // Combined prompt for analysis + aggregation
    const combinedPrompt = `You are a STRICT EXPERT ATTORNEY reviewing and synthesizing responses from your research team.

ANALYSIS CONTEXT:
${analysisContext}

AGGREGATION CONTEXT:
${aggregationContext}

TASK:
1. Analyze the completeness and quality of the slave responses
2. Generate a comprehensive, well-structured final answer

CRITICAL OUTPUT REQUIREMENT:
You MUST respond with ONLY a raw JSON object. No markdown, no code blocks, no explanations.
Start your response with { and end with }

REQUIRED JSON FORMAT:
{
  "analysis": {
    "isComplete": false,
    "chunksProcessed": ${chunksProcessedSoFar || 0},
    "totalChunks": ${totalChunks || 0},
    "gaps": ["example gap 1"],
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
  },
  "aggregation": "Your comprehensive final answer here. Include all relevant information, remove duplicates, ensure clarity and completeness. This should be a well-structured response that would stand up in court."
}

RULES:
- analysis.isComplete: true only if ALL information is found and verified
- analysis.confidence: 0.0-1.0 (be honest, typical first iteration: 0.6-0.7)
- analysis.nextOrders: REQUIRED if confidence < 0.85
- aggregation: Comprehensive final answer (minimum 500 words, maximum ${Math.floor(optimalMaxTokens * 0.8)} tokens)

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
    { role: 'system', content: `You are a STRICT EXPERT ATTORNEY reviewing responses from your research team.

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
      logger.warn('⚠️ Empty aggregation context, using fallback');
      const allResponses = getAllSlaveResponses(slaveContexts);
      return {
        response: allResponses
          .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
          .join('\n\n---\n\n'),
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
      logger.error('❌ Empty aggregation response after retry, using fallback', {
        iteration: currentIteration,
        model: response?.model,
        usage: response?.usage,
        slaveCount: slaveContexts.length
      });
      const allResponses = getAllSlaveResponses(slaveContexts);
      return {
        response: allResponses
          .map(r => `[Slave ${r.slaveId}]: ${r.response}`)
          .join('\n\n---\n\n'),
        isTruncated: false
      };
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

${querySpec?.retrievalCharacteristics?.needsStructuredOutput 
  ? 'IMPORTANT: The user needs structured output. Use STRUCTURED TEXT FORMAT ONLY - NO TABLES, NO MARKDOWN TABLES, NO ASCII TABLES. Use clear sections, bullet points, and numbered lists with all requested fields.\n' 
  : ''}${temporalInstructions}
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
${isTemporal ? '7. For temporal queries: Identify events, their timestamps, and sequence relationships (what happened before/after what)' : ''}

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
  
  // Query understanding: Extract key requirements
  const queryUnderstanding = [];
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
   - Ensure no speculation or assumptions

3. QUALITY: Would this response stand up in court?
   - Is the answer comprehensive enough?
   - Are all requested fields present?
   - Is the format appropriate?

4. GAPS IDENTIFICATION: What's missing?
   - Missing date ranges (if query has dates, check coverage; if no dates, ensure all docs checked)
   - Missing entities or identifiers
   - Incomplete information
   - Quality issues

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
       "specificInstructions": "Confidence is 70% (target: 85%). Re-verify: (1) All dates are accurate, (2) All quantities/amounts are exact, (3) All party names are spelled correctly, (4) No missing fields. Report back with confidence level."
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
