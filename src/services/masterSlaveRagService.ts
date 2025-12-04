/**
 * Master-Slave RAG Service with Context Persistence
 * 
 * Distributes chunks across multiple slave agents, each processing 20 chunks,
 * then uses a master agent to analyze, detect gaps, and aggregate responses.
 * 
 * Key features:
 * - Context persistence: Each slave maintains its original chunks and response history
 * - Full aggregation: Master aggregates ALL responses (original + refinements)
 * - Iterative refinement: Slaves can be refined while keeping original context
 * - Gap detection: Master identifies missing data and requests refinements
 */

import { SearchResult } from './searchService';
import { QuerySpec } from '../types/queryTransformation';
import logger from '../utils/logger';
import aiService from './aiService';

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
}

interface SlaveContext {
  slaveId: number;
  originalChunks: SearchResult[];  // NEVER changes - always available
  originalResponse?: string;         // First response
  refinementHistory: Array<{
    iteration: number;
    refinementQuery?: string;
    response: string;
    extractedData?: any;
    timestamp: Date;
  }>;
  metadata: SlaveResponse['metadata'];
  isActive: boolean;
  lastUpdated: Date;
}

interface MasterAnalysis {
  completeness: {
    isComplete: boolean;
    missingYears?: number[];
    missingDateRanges?: { from: string; to: string }[];
    missingEntities?: string[];
    gaps: string[];
  };
  quality: {
    confidence: number;
    issues: string[];
  };
  needsMoreData: boolean;
  refinementQueries?: Array<{
    query: string;
    targetSlaves?: number[];  // Which slaves to refine (null = all)
    focusAreas?: string[];     // What to focus on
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

const CHUNKS_PER_SLAVE = 20;
const MAX_ITERATIONS = 2;

/**
 * Process query using master-slave architecture with context persistence
 */
export async function processWithMasterSlave(
  userQuery: string,
  allChunks: SearchResult[],
  querySpec?: QuerySpec,
  options: {
    tenantId?: string;
    maxIterations?: number;
    chunksPerSlave?: number;
  } = {}
): Promise<MasterSlaveRAGResult> {
  const maxIterations = options.maxIterations || MAX_ITERATIONS;
  const chunksPerSlave = options.chunksPerSlave || CHUNKS_PER_SLAVE;
  
  // ENTRY POINT LOG - This confirms master-slave is being called
  console.log('🎯 ===== MASTER-SLAVE RAG ENTRY POINT =====');
  logger.info('🎯 ===== MASTER-SLAVE RAG ENTRY POINT =====');
  console.log('🎯 Starting Master-Slave RAG:', {
    totalChunks: allChunks.length,
    chunksPerSlave,
    maxIterations,
    expectedSlaves: Math.ceil(allChunks.length / chunksPerSlave),
    query: userQuery.substring(0, 100)
  });
  logger.info('🎯 Starting Master-Slave RAG with Context Persistence:', {
    totalChunks: allChunks.length,
    chunksPerSlave,
    maxIterations,
    expectedSlaves: Math.ceil(allChunks.length / chunksPerSlave),
    query: userQuery.substring(0, 100),
    hasQuerySpec: !!querySpec,
    requiresExhaustive: querySpec?.retrievalCharacteristics?.requiresExhaustiveRetrieval,
    needsStructured: querySpec?.retrievalCharacteristics?.needsStructuredOutput
  });

  // Step 1: Initial distribution - create slave contexts
  // IMPORTANT: Each slave gets ONLY 20 chunks, master NEVER sees chunks directly
  const slaveContexts = createSlaveContexts(allChunks, chunksPerSlave);
  
  console.log(`📦 Created ${slaveContexts.length} slave contexts (each with max ${chunksPerSlave} chunks)`);
  console.log(`📦 Chunk distribution: ${slaveContexts.map(s => `${s.slaveId}:${s.originalChunks.length}`).join(', ')}`);
  logger.info(`📦 Created ${slaveContexts.length} slave contexts`, {
    totalChunks: allChunks.length,
    chunksPerSlave,
    distribution: slaveContexts.map(s => ({
      slaveId: s.slaveId,
      chunks: s.originalChunks.length
    }))
  });

  const aggregationHistory: MasterSlaveRAGResult['aggregationHistory'] = [];
  let iteration = 0;

  while (iteration < maxIterations) {
    iteration++;
    console.log(`🔄 Master-Slave Iteration ${iteration}/${maxIterations}`);
    logger.info(`🔄 Master-Slave Iteration ${iteration}/${maxIterations}`);

    // Step 2: Process active slaves (parallel)
    const activeSlaves = slaveContexts.filter(s => s.isActive);
    
    if (activeSlaves.length === 0) {
      logger.info('✅ No active slaves remaining');
      break;
    }

    const slavePromises = activeSlaves.map(slaveContext => {
      if (iteration === 1) {
        // First iteration: process original query
        return processSlaveAgent(
          userQuery,
          slaveContext,
          iteration,
          querySpec
        );
      } else {
        // Subsequent iterations: refinement queries
        return processSlaveRefinement(
          slaveContext,
          iteration,
          querySpec
        );
      }
    });

    const slaveResults = await Promise.all(slavePromises);

    // Step 3: Update slave contexts with new responses
    updateSlaveContexts(slaveContexts, slaveResults, iteration);

    // Step 4: Master analyzes ALL responses (across all iterations)
    const allResponses = getAllSlaveResponses(slaveContexts);
    const masterAnalysis = await analyzeWithMaster(
      userQuery,
      allResponses,
      slaveContexts,
      querySpec,
      iteration
    );

    console.log('👑 Master analysis complete:', {
      isComplete: masterAnalysis.completeness.isComplete,
      needsMoreData: masterAnalysis.needsMoreData,
      gaps: masterAnalysis.completeness.gaps,
      activeSlaves: activeSlaves.length
    });
    logger.info('👑 Master analysis complete:', {
      isComplete: masterAnalysis.completeness.isComplete,
      needsMoreData: masterAnalysis.needsMoreData,
      gaps: masterAnalysis.completeness.gaps,
      activeSlaves: activeSlaves.length
    });

    // Step 5: Master aggregates ALL responses (old + new)
    const aggregatedResponse = await aggregateWithMaster(
      userQuery,
      slaveContexts,  // Pass full contexts, not just current responses
      querySpec,
      iteration
    );

    aggregationHistory.push({
      iteration,
      aggregatedResponse,
      slaveCount: activeSlaves.length,
      includedResponses: slaveContexts.map(s => s.slaveId)
    });

    // Step 6: Check if we need more iterations
    if (masterAnalysis.completeness.isComplete || !masterAnalysis.needsMoreData) {
      logger.info('✅ Master determined response is complete');
      break;
    }

    // Step 7: Prepare refinement queries for next iteration
    if (masterAnalysis.refinementQueries && masterAnalysis.refinementQueries.length > 0) {
      logger.info('🔍 Master preparing refinement queries...');
      
      // Update slave contexts with refinement queries
      applyRefinementQueries(slaveContexts, masterAnalysis.refinementQueries);
      
      // Mark slaves as needing refinement
      markSlavesForRefinement(slaveContexts, masterAnalysis.refinementQueries);
    } else {
      break;
    }
  }

  // Final aggregation with ALL historical responses
  const finalResponse = await aggregateWithMaster(
    userQuery,
    slaveContexts,
    querySpec,
    iteration,
    true // Final aggregation
  );

  const finalMasterAnalysis = await analyzeWithMaster(
    userQuery,
    getAllSlaveResponses(slaveContexts),
    slaveContexts,
    querySpec,
    iteration
  );

  console.log('✅ Master-Slave RAG complete:', {
    iterations: iteration,
    totalSlaves: slaveContexts.length,
    totalChunksProcessed: slaveContexts.reduce((sum, s) => sum + s.originalChunks.length, 0),
    finalResponseLength: finalResponse.length
  });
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
 * Create slave contexts from chunks
 */
function createSlaveContexts(
  chunks: SearchResult[],
  chunksPerSlave: number
): SlaveContext[] {
  // Sort by score
  const sortedChunks = [...chunks].sort((a, b) => (b.score || 0) - (a.score || 0));

  const contexts: SlaveContext[] = [];
  let slaveId = 1;

  for (let i = 0; i < sortedChunks.length; i += chunksPerSlave) {
    const batch = sortedChunks.slice(i, i + chunksPerSlave);
    
    const metadata = extractChunkMetadata(batch);
    
    contexts.push({
      slaveId: slaveId++,
      originalChunks: batch,  // Store original chunks - never changes
      refinementHistory: [],
      metadata,
      isActive: true,
      lastUpdated: new Date()
    });
  }

  return contexts;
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
  console.log(`🤖 Slave ${slaveContext.slaveId} processing ${slaveContext.originalChunks.length} chunks (iteration ${iteration})`);
  logger.info(`🤖 Slave ${slaveContext.slaveId} processing ${slaveContext.originalChunks.length} chunks (iteration ${iteration})`);

  // Build context from original chunks (always available)
  const context = buildSlaveContext(slaveContext.originalChunks);

  // Create prompt for slave
  const slavePrompt = buildSlavePrompt(userQuery, context, querySpec);

  // Get response from slave
  const response = await aiService.chat([
    { role: 'system', content: 'You are a specialized document analysis agent. Analyze the provided chunks and answer the query based on the information available.' },
    { role: 'user', content: slavePrompt }
  ], {
    maxTokens: 2000,
    temperature: 0.3
  });

  console.log(`✅ Slave ${slaveContext.slaveId} complete:`, {
    responseLength: response.text.length,
    documents: slaveContext.metadata.documentIds.length
  });
  logger.info(`✅ Slave ${slaveContext.slaveId} complete:`, {
    responseLength: response.text.length,
    documents: slaveContext.metadata.documentIds.length
  });

  return {
    slaveId: slaveContext.slaveId,
    chunks: slaveContext.originalChunks,  // Always use original chunks
    response: response.text,
    metadata: slaveContext.metadata,
    iteration,
    isRefinement: false
  };
}

/**
 * Process slave refinement (subsequent iterations)
 */
async function processSlaveRefinement(
  slaveContext: SlaveContext,
  iteration: number,
  querySpec?: QuerySpec
): Promise<SlaveResponse> {
  logger.info(`🔄 Slave ${slaveContext.slaveId} processing refinement (iteration ${iteration})`);

  // Get the latest refinement query for this slave
  const latestRefinement = slaveContext.refinementHistory
    .filter(r => r.iteration === iteration - 1)
    .pop();

  if (!latestRefinement || !latestRefinement.refinementQuery) {
    // No refinement query, return original response
    return {
      slaveId: slaveContext.slaveId,
      chunks: slaveContext.originalChunks,
      response: slaveContext.originalResponse || '',
      metadata: slaveContext.metadata,
      iteration,
      isRefinement: false
    };
  }

  // Build context: Include original chunks + previous responses
  const originalContext = buildSlaveContext(slaveContext.originalChunks);
  const previousResponses = buildPreviousResponsesContext(slaveContext);

  // Create refinement prompt
  const refinementPrompt = buildRefinementPrompt(
    latestRefinement.refinementQuery,
    originalContext,
    previousResponses,
    querySpec
  );

  // Get refined response
  const response = await aiService.chat([
    { role: 'system', content: 'You are a specialized document analysis agent. You have already analyzed these chunks. Now refine your analysis based on the new requirements while keeping all previous information.' },
    { role: 'user', content: refinementPrompt }
  ], {
    maxTokens: 2000,
    temperature: 0.3
  });

  logger.info(`✅ Slave ${slaveContext.slaveId} refinement complete:`, {
    responseLength: response.text.length
  });

  return {
    slaveId: slaveContext.slaveId,
    chunks: slaveContext.originalChunks,  // Always use original chunks
    response: response.text,
    metadata: slaveContext.metadata,
    iteration,
    isRefinement: true,
    refinementQuery: latestRefinement.refinementQuery
  };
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
 * Analyze with master (considers ALL responses)
 */
async function analyzeWithMaster(
  userQuery: string,
  allResponses: SlaveResponse[],
  slaveContexts: SlaveContext[],
  querySpec?: QuerySpec,
  currentIteration?: number
): Promise<MasterAnalysis> {
  console.log('👑 Master analyzing ALL responses (including historical)...');
  logger.info('👑 Master analyzing ALL responses (including historical)...');

  // Build comprehensive analysis context
  const analysisContext = buildMasterAnalysisContext(
    userQuery,
    allResponses,
    slaveContexts,
    currentIteration
  );

  const masterPrompt = buildMasterAnalysisPrompt(userQuery, analysisContext, querySpec);

  const response = await aiService.chat([
    { role: 'system', content: 'You are a master coordinator agent. Analyze responses from multiple worker agents across ALL iterations. Determine if the query has been fully answered. Identify gaps considering ALL historical responses.' },
    { role: 'user', content: masterPrompt }
  ], {
    maxTokens: 2000,
    temperature: 0.1
  });

  const analysis = parseMasterAnalysis(response.text, allResponses, querySpec);

  return analysis;
}

/**
 * Aggregate with master (includes ALL historical responses)
 */
async function aggregateWithMaster(
  userQuery: string,
  slaveContexts: SlaveContext[],  // Full contexts with history
  querySpec?: QuerySpec,
  currentIteration?: number,
  isFinal: boolean = false
): Promise<string> {
  console.log(`👑 Master aggregating responses from ${slaveContexts.length} slaves (NOT chunks - only slave responses)`);
  logger.info(`👑 Master aggregating ALL responses (iteration ${currentIteration}, final: ${isFinal})...`, {
    slaveCount: slaveContexts.length,
    note: 'Master receives ONLY slave responses, NOT chunks directly'
  });

  // Build comprehensive aggregation context with ALL responses
  const aggregationContext = buildComprehensiveAggregationContext(
    slaveContexts,
    currentIteration
  );

  const aggregationPrompt = buildMasterAggregationPrompt(
    userQuery,
    aggregationContext,
    querySpec,
    isFinal
  );

  const systemPrompt = isFinal 
    ? 'You are a master coordinator agent responsible for creating the final, user-facing response. Your role is to synthesize information from multiple worker agents and present it in a clear, professional, and well-organized manner that is easy for users to read and understand. Format your response with proper structure, use clear headings when appropriate, and ensure the information flows logically. Remove duplicates but preserve all unique information. Make the response presentable and user-friendly.'
    : 'You are a master coordinator agent. Synthesize responses from multiple worker agents across ALL iterations. Include information from both original and refined responses. Remove duplicates but preserve all unique information.';

  const response = await aiService.chat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: aggregationPrompt }
  ], {
    maxTokens: 4000,
    temperature: 0.3
  });

  return response.text;
}

/**
 * Build comprehensive aggregation context (includes ALL iterations)
 */
function buildComprehensiveAggregationContext(
  slaveContexts: SlaveContext[],
  currentIteration?: number
): string {
  const sections: string[] = [];

  for (const context of slaveContexts) {
    const slaveSection: string[] = [];
    slaveSection.push(`[Worker Agent ${context.slaveId}]`);
    slaveSection.push(`Documents: ${context.metadata.documentIds.join(', ')}`);
    slaveSection.push(`Years: ${context.metadata.years?.join(', ') || 'N/A'}`);

    // Original response
    if (context.originalResponse) {
      slaveSection.push(`\n--- Original Response (Iteration 1) ---`);
      slaveSection.push(context.originalResponse);
    }

    // Refinement responses
    if (context.refinementHistory.length > 0) {
      for (const refinement of context.refinementHistory) {
        if (refinement.iteration > 1) {
          slaveSection.push(`\n--- Refined Response (Iteration ${refinement.iteration}) ---`);
          if (refinement.refinementQuery) {
            slaveSection.push(`Refinement Focus: ${refinement.refinementQuery}`);
          }
          slaveSection.push(refinement.response);
        }
      }
    }

    sections.push(slaveSection.join('\n'));
  }

  return sections.join('\n\n---\n\n');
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
 * Apply refinement queries to slave contexts
 */
function applyRefinementQueries(
  slaveContexts: SlaveContext[],
  refinementQueries: MasterAnalysis['refinementQueries']
): void {
  if (!refinementQueries) return;

  for (const refinementQuery of refinementQueries) {
    const targetSlaves = refinementQuery.targetSlaves || 
      slaveContexts.map(s => s.slaveId);

    for (const slaveId of targetSlaves) {
      const context = slaveContexts.find(s => s.slaveId === slaveId);
      if (!context) continue;

      // Store refinement query for next iteration
      // It will be picked up in processSlaveRefinement
      const nextIteration = context.refinementHistory.length + 1;
      
      // Check if refinement query already exists for this iteration
      const existing = context.refinementHistory.find(r => r.iteration === nextIteration);
      if (!existing) {
        context.refinementHistory.push({
          iteration: nextIteration,
          refinementQuery: refinementQuery.query,
          response: '',  // Will be filled in next iteration
          timestamp: new Date()
        });
      } else {
        // Update existing refinement query
        existing.refinementQuery = refinementQuery.query;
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
 * Build prompt for slave agent
 */
function buildSlavePrompt(
  query: string,
  context: string,
  querySpec?: QuerySpec
): string {
  return `Query: ${query}

${querySpec?.retrievalCharacteristics?.needsStructuredOutput 
  ? 'IMPORTANT: The user needs structured output (e.g., table format, list with specific fields). Extract and format data accordingly.\n' 
  : ''}

Context from documents:
${context}

Instructions:
1. Answer the query based ONLY on the provided context
2. If the query asks for "all" items, list all that are found in the context
3. Extract specific information requested (dates, quantities, PO numbers, etc.)
4. If structured output is needed, format accordingly
5. If information is missing, note what is missing

Response:`;
}

/**
 * Build master analysis prompt
 */
function buildMasterAnalysisPrompt(
  query: string,
  analysisContext: string,
  querySpec?: QuerySpec
): string {
  const requiresAll = querySpec?.retrievalCharacteristics?.requiresExhaustiveRetrieval;
  
  return `Query: ${query}

${requiresAll ? 'CRITICAL: This query requires EXHAUSTIVE retrieval - ALL matching items must be found.\n' : ''}

Responses from worker agents (across ALL iterations):
${analysisContext}

Analyze:
1. Is the query fully answered? (Check for "all", "every", "for each" requirements)
2. Are there gaps in coverage? (Missing years, dates, entities, document types)
3. If query asks for "all" but responses only cover specific years/dates, identify missing ranges
4. Quality assessment: Are responses accurate and complete?
5. Consider ALL responses from ALL iterations - are there still gaps?

Respond in JSON format:
{
  "isComplete": boolean,
  "gaps": ["gap description 1", "gap description 2"],
  "missingYears": [2020, 2021] or null,
  "missingDateRanges": [{"from": "2020-01-01", "to": "2021-12-31"}] or null,
  "missingEntities": ["entity1", "entity2"] or null,
  "needsMoreData": boolean,
  "refinementQueries": [{"query": "query to get missing data 1", "targetSlaves": [1, 2]}, {"query": "query 2"}] or null,
  "confidence": 0.0-1.0,
  "issues": ["issue 1", "issue 2"]
}`;
}

/**
 * Build master aggregation prompt
 */
function buildMasterAggregationPrompt(
  query: string,
  aggregationContext: string,
  querySpec?: QuerySpec,
  isFinal: boolean = false
): string {
  const needsStructured = querySpec?.retrievalCharacteristics?.needsStructuredOutput;
  
  if (isFinal) {
    // Enhanced prompt for final, user-facing response
    return `Query: ${query}

${needsStructured ? 'IMPORTANT: Format response as structured data (table, list with specific fields per item).\n' : ''}
FINAL AGGREGATION: This is the final response that will be presented directly to the user. Ensure it is complete, accurate, and professionally formatted.

Responses from worker agents (across ALL iterations):
${aggregationContext}

Instructions for Final Response:
1. Synthesize all responses into a comprehensive, well-structured answer
2. Include information from BOTH original and refined responses
3. Remove duplicates but preserve all unique information
4. ${needsStructured ? 'Format as structured output (table/list) with all requested fields. Use clear column headers and organize data logically.' : 'Present in a clear, organized, and professional format. Use:\n   - Clear headings and subheadings when appropriate\n   - Bullet points or numbered lists for multiple items\n   - Paragraphs that flow logically\n   - Professional language that is easy to understand'}
5. Ensure ALL items found across all agents and iterations are included
6. Maintain accuracy and completeness - verify all facts are correct
7. If responses were refined, prioritize the most complete/refined information
8. Make the response visually appealing and easy to scan
9. Use proper formatting (bold for emphasis when needed, clear section breaks)
10. Ensure the response directly answers the user's query in a comprehensive manner

Present your final response in a manner that is ready for direct presentation to the user:`;
  }
  
  // Standard prompt for intermediate aggregations
  return `Query: ${query}

${needsStructured ? 'IMPORTANT: Format response as structured data (table, list with specific fields per item).\n' : ''}

Responses from worker agents (across ALL iterations):
${aggregationContext}

Instructions:
1. Synthesize all responses into a comprehensive answer
2. Include information from BOTH original and refined responses
3. Remove duplicates but preserve all unique information
4. ${needsStructured ? 'Format as structured output (table/list) with all requested fields' : 'Present in clear, organized format'}
5. Ensure ALL items found across all agents and iterations are included
6. Maintain accuracy and completeness
7. If responses were refined, prioritize the most complete/refined information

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
 * Parse master analysis response
 */
function parseMasterAnalysis(
  responseText: string,
  allResponses: SlaveResponse[],
  querySpec?: QuerySpec
): MasterAnalysis {
  try {
    // Try to extract JSON from response
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        completeness: {
          isComplete: parsed.isComplete || false,
          missingYears: parsed.missingYears || undefined,
          missingDateRanges: parsed.missingDateRanges || undefined,
          missingEntities: parsed.missingEntities || undefined,
          gaps: parsed.gaps || []
        },
        quality: {
          confidence: parsed.confidence || 0.5,
          issues: parsed.issues || []
        },
        needsMoreData: parsed.needsMoreData || false,
        refinementQueries: parsed.refinementQueries || undefined
      };
    }
  } catch (error) {
    logger.warn('Failed to parse master analysis JSON, using fallback', error);
  }

  // Fallback: Simple heuristic analysis
  const allYears = new Set<number>();
  allResponses.forEach(slave => {
    slave.metadata.years?.forEach(year => allYears.add(year));
  });

  return {
    completeness: {
      isComplete: true, // Conservative default
      gaps: []
    },
    quality: {
      confidence: 0.7,
      issues: []
    },
    needsMoreData: false
  };
}

