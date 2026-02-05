/**
 * Recursive RAG Service
 * 
 * Executes multi-step task plans by running sub-tasks recursively
 */

import { RecursiveRetrievalOptions, RetrievalResult } from '../types/retrievalStrategies';
import { TaskPlan, SubTask } from '../types/taskPlanning';
import { SearchResult, searchChunksHybrid, searchChunksExhaustive } from './searchService';
import { contextualRetrieve } from './contextualRetrievalService';
import { multiQueryRetrieve } from './multiQueryRagService';
import { extractDirectQuestion, generateSubQuestions, extractDirectQuestionAndSubQuestions, aceRetrieve } from './aceStrategyService';
import { extractStructuredEntities, StructuredEntity } from './structuredExtractionService';
import { filterEntities, FilterCriteria } from './filteringService';
import { FEATURE_FLAGS } from '../config/featureFlags';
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
 * Perform recursive retrieval based on task plan
 */
export async function recursiveRetrieve(
  taskPlan: TaskPlan,
  options: RecursiveRetrievalOptions
): Promise<RetrievalResult> {
  const startTime = Date.now();

  logger.info('🔄 Starting recursive retrieval:', {
    taskType: taskPlan.taskType,
    subTasks: taskPlan.subTasks.length,
    complexity: taskPlan.estimatedComplexity
  });

  try {
    // Resolve dependencies and get execution order
    const executionOrder = resolveDependencies(taskPlan.subTasks);

    logger.info('📋 Execution order:', {
      steps: executionOrder.map(st => st.step)
    });

    // Execute sub-tasks in order
    const allResults: SearchResult[][] = [];
    const structuredEntities: StructuredEntity[][] = []; // Store extracted entities
    const intermediateResults: Array<{
      subTask: string;
      resultCount: number;
      entityCount?: number;
    }> = [];

    for (const subTask of executionOrder) {
      logger.info(`🔄 Executing sub-task ${subTask.step}: ${subTask.description}`);

      // Get previous results for dependent tasks
      const previousResults = getPreviousResults(subTask, allResults, executionOrder);
      const previousEntities = getPreviousEntities(subTask, structuredEntities, executionOrder);

      // Execute sub-task based on type
      if (subTask.structuredExtractionNeeded) {
        // Structured extraction sub-task
        const extractionResult = await executeStructuredExtraction(
          subTask,
          previousResults,
          options
        );
        structuredEntities.push(extractionResult.entities);
        intermediateResults.push({
          subTask: subTask.description || `Step ${subTask.step}`,
          resultCount: previousResults.length,
          entityCount: extractionResult.entities.length
        });
        logger.info(`✅ Sub-task ${subTask.step} complete:`, {
          entitiesExtracted: extractionResult.entities.length
        });
      } else if (subTask.filteringNeeded) {
        // Filtering sub-task
        const filterResult = await executeFiltering(
          subTask,
          previousEntities,
          options
        );
        structuredEntities.push(filterResult.filteredEntities);
        intermediateResults.push({
          subTask: subTask.description || `Step ${subTask.step}`,
          resultCount: 0,
          entityCount: filterResult.filteredEntities.length
        });
        logger.info(`✅ Sub-task ${subTask.step} complete:`, {
          entitiesBefore: filterResult.totalBefore,
          entitiesAfter: filterResult.totalAfter,
          filteredOut: filterResult.filteredOut
        });
      } else if (subTask.formattingNeeded) {
        // Formatting sub-task (handled later in LLM)
        // Just pass through previous entities
        if (previousEntities.length > 0) {
          structuredEntities.push(previousEntities);
        }
        intermediateResults.push({
          subTask: subTask.description || `Step ${subTask.step}`,
          resultCount: 0,
          entityCount: previousEntities.length
        });
        logger.info(`✅ Sub-task ${subTask.step} complete:`, {
          entitiesToFormat: previousEntities.length
        });
      } else {
        // Regular retrieval sub-task
        const subTaskResults = await executeSubTask(
          subTask,
          previousResults,
          options
        );
        allResults.push(subTaskResults);
        intermediateResults.push({
          subTask: subTask.description || `Step ${subTask.step}`,
          resultCount: subTaskResults.length
        });
        logger.info(`✅ Sub-task ${subTask.step} complete:`, {
          resultCount: subTaskResults.length
        });
      }
    }

    // Aggregate results from all sub-tasks
    const aggregatedResults = aggregateSubTaskResults(allResults);

    // Get final structured entities (from last extraction/filtering step)
    const finalEntities = structuredEntities.length > 0
      ? structuredEntities[structuredEntities.length - 1]
      : [];

    // If we have structured entities, convert them to chunks for LLM processing
    let finalChunks = aggregatedResults;
    if (finalEntities.length > 0) {
      // Convert entities to chunks for LLM formatting
      finalChunks = convertEntitiesToChunks(finalEntities, aggregatedResults);
    }

    // Limit results (only if not exhaustive)
    const characteristics = options.querySpec?.retrievalCharacteristics;
    const requiresExhaustive = characteristics?.requiresExhaustiveRetrieval === true;

    // For exhaustive retrieval, use maxRetrievalSize from characteristics if available
    const effectiveMaxSize = requiresExhaustive
      ? (characteristics?.maxRetrievalSize || 5000)  // High limit for exhaustive
      : (options.maxResults || 100);  // Increased default from 50 to 100

    const limitedResults = requiresExhaustive
      ? finalChunks.slice(0, effectiveMaxSize) // Still respect maxRetrievalSize but use higher limit
      : finalChunks.slice(0, effectiveMaxSize);

    if (requiresExhaustive) {
      logger.info('✅ Exhaustive retrieval enabled for recursive - using high limit:', {
        totalChunks: limitedResults.length,
        maxRetrievalSize: effectiveMaxSize
      });
    }

    // Build document summary
    const documents = buildDocumentSummary(limitedResults);

    const searchTime = Date.now() - startTime;

    logger.info('✅ Recursive retrieval complete:', {
      subTasks: taskPlan.subTasks.length,
      totalResults: aggregatedResults.length,
      finalEntities: finalEntities.length,
      finalResults: limitedResults.length,
      searchTime
    });

    return {
      chunks: limitedResults,
      documents,
      totalCount: limitedResults.length,
      searchTime,
      strategy: 'recursive',
      metadata: {
        subTaskResults: intermediateResults,
        structuredEntities: finalEntities.length > 0 ? finalEntities : undefined
      }
    };
  } catch (error) {
    logger.error('❌ Recursive retrieval failed:', error);
    throw error;
  }
}

/**
 * Execute a single sub-task
 */
export async function executeSubTask(
  subTask: SubTask,
  previousResults: SearchResult[],
  options: RecursiveRetrievalOptions
): Promise<SearchResult[]> {
  try {
    // If sub-task has no search query, it's an aggregation step
    if (!subTask.searchQuery || subTask.searchQuery.trim() === '') {
      logger.info(`⏭️ Skipping search for aggregation sub-task ${subTask.step}`);
      return previousResults; // Return previous results for aggregation
    }

    // Build query with context from previous results
    const contextualQuery = buildContextualQuery(subTask, previousResults);

    // Log the query being used for OpenSearch

    // Execute search based on strategy
    switch (subTask.searchStrategy) {
      case 'ace':
        // ACE Strategy: Extract direct question, generate sub-questions, and perform parallel retrieval
        logger.info(`🎯 Executing ACE strategy for sub-task ${subTask.step}`);

        // Use combined extraction if feature flag enabled
        let directQuestion: string;
        let subQuestions: string[];

        if (FEATURE_FLAGS.ENABLE_COMBINED_ACE_EXTRACTION) {
          try {
            const combined = await extractDirectQuestionAndSubQuestions(contextualQuery);
            directQuestion = combined.directQuestion;
            subQuestions = combined.subQuestions;
          } catch (error) {
            logger.warn('⚠️ Combined ACE extraction failed, falling back to separate calls:', error);
            // Fallback to separate calls
            const directQuestionResult = await extractDirectQuestion(contextualQuery);
            directQuestion = directQuestionResult.directQuestion;
            const subQuestionsResult = await generateSubQuestions(contextualQuery, directQuestion);
            subQuestions = subQuestionsResult.subQuestions;
          }
        } else {
          // Use separate calls (existing behavior)
          const directQuestionResult = await extractDirectQuestion(contextualQuery);
          directQuestion = directQuestionResult.directQuestion;
          const subQuestionsResult = await generateSubQuestions(contextualQuery, directQuestion);
          subQuestions = subQuestionsResult.subQuestions;
        }

        // Check for exhaustive retrieval
        const characteristics = options.querySpec?.retrievalCharacteristics;
        const maxRetrievalSize = characteristics?.maxRetrievalSize || options.maxResults || 50;

        const aceResult = await aceRetrieve(
          contextualQuery,
          directQuestion,
          subQuestions,
          {
            tenantId: options.tenantId,
            docId: options.docId,
            maxResults: maxRetrievalSize,
            minScore: options.minScore || 0.5,
            searchType: 'hybrid',
            querySpec: options.querySpec,
            chunksIndex: options.chunksIndex
          }
        );
        return aceResult.chunks;

      case 'contextual':
        const contextualResult = await contextualRetrieve({
          query: contextualQuery,
          strategy: 'contextual',
          maxResults: options.maxResults || 50,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          querySpec: options.querySpec,
          chunksIndex: options.chunksIndex
        });
        return contextualResult.chunks;

      case 'multi-query':
        const multiQueryResult = await multiQueryRetrieve(contextualQuery, {
          query: contextualQuery,
          numVariations: 2,  // ✅ FIX: Reduced from 3 to 2 to avoid OpenSearch nested clause limit
          maxResults: options.maxResults || 50,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          querySpec: options.querySpec,
          chunksIndex: options.chunksIndex
        });
        return multiQueryResult.chunks;

      case 'recursive':
        // For recursive strategy, use contextual as fallback
        const recursiveResult = await contextualRetrieve({
          query: contextualQuery,
          strategy: 'contextual',
          maxResults: options.maxResults || 50,
          tenantId: options.tenantId,
          docId: options.docId,
          minScore: options.minScore,
          chunksIndex: options.chunksIndex
        });
        return recursiveResult.chunks;

      case 'adaptive':
      case 'hybrid':
      default:
        // Use hybrid search
        const service = await getAIService();
        const embedding = await service.embed(contextualQuery);
        const vector = Array.isArray(embedding) ? embedding[0].vector : embedding.vector;

        // Check for exhaustive retrieval
        const char = options.querySpec?.retrievalCharacteristics;
        const maxSize = char?.maxRetrievalSize || options.maxResults || 50;
        const requiresExhaustive = char?.requiresExhaustiveRetrieval === true;

        if (requiresExhaustive) {
          return await searchChunksExhaustive(vector, contextualQuery, {
            size: maxSize,
            tenantId: options.tenantId,
            docId: options.docId,
            minScore: options.minScore,
            querySpec: options.querySpec,
            chunksIndex: options.chunksIndex
          });
        } else {
          return await searchChunksHybrid(vector, contextualQuery, {
            size: maxSize,
            tenantId: options.tenantId,
            docId: options.docId,
            minScore: options.minScore,
            querySpec: options.querySpec,
            chunksIndex: options.chunksIndex
          });
        }
    }
  } catch (error) {
    logger.error(`❌ Failed to execute sub-task ${subTask.step}:`, error);
    return []; // Return empty results on error
  }
}

/**
 * Build contextual query from sub-task and previous results
 */
function buildContextualQuery(
  subTask: SubTask,
  previousResults: SearchResult[]
): string {
  let query = subTask.searchQuery;

  // If we have previous results, add context
  if (previousResults.length > 0) {
    // Extract key terms from previous results
    const keyTerms = extractKeyTerms(previousResults);
    if (keyTerms.length > 0) {
      query = `${query} ${keyTerms.join(' ')}`;
    }
  }

  return query;
}

/**
 * Extract key terms from search results
 */
function extractKeyTerms(results: SearchResult[]): string[] {
  const terms = new Set<string>();

  // Extract from top results
  const topResults = results.slice(0, 5);
  for (const result of topResults) {
    const text = (result.text || '').toLowerCase();
    // Extract potential key terms (simple heuristic)
    const words = text.split(/\s+/).filter(w => w.length > 4);
    words.slice(0, 3).forEach(w => terms.add(w));
  }

  return Array.from(terms).slice(0, 5);
}

/**
 * Get previous results for dependent sub-tasks
 */
function getPreviousResults(
  subTask: SubTask,
  allResults: SearchResult[][],
  executionOrder: SubTask[]
): SearchResult[] {
  if (!subTask.dependsOn || subTask.dependsOn.length === 0) {
    return [];
  }

  // Collect results from all dependent steps
  const previousResults: SearchResult[] = [];
  for (const depStep of subTask.dependsOn) {
    const depIndex = executionOrder.findIndex(st => st.step === depStep);
    if (depIndex >= 0 && depIndex < allResults.length) {
      previousResults.push(...allResults[depIndex]);
    }
  }

  return previousResults;
}

/**
 * Aggregate results from multiple sub-tasks
 */
export function aggregateSubTaskResults(allResults: SearchResult[][]): SearchResult[] {
  // Combine all results
  const combined: SearchResult[] = [];
  for (const resultSet of allResults) {
    combined.push(...resultSet);
  }

  // Deduplicate by chunk_id or doc_id
  const seen = new Set<string>();
  const unique: SearchResult[] = [];

  for (const result of combined) {
    const key = result.chunk_id || result.doc_id || '';
    if (key && !seen.has(key)) {
      seen.add(key);
      unique.push(result);
    } else if (!key) {
      // If no key, add anyway (shouldn't happen but handle gracefully)
      unique.push(result);
    }
  }

  // Sort by score (descending)
  unique.sort((a, b) => (b.score || 0) - (a.score || 0));

  return unique;
}

/**
 * Resolve dependencies and return sub-tasks in execution order
 * Uses topological sort
 */
export function resolveDependencies(subTasks: SubTask[]): SubTask[] {
  // Create a map for quick lookup
  const taskMap = new Map<number, SubTask>();
  for (const task of subTasks) {
    taskMap.set(task.step, task);
  }

  // Build dependency graph
  const inDegree = new Map<number, number>();
  const graph = new Map<number, number[]>();

  for (const task of subTasks) {
    inDegree.set(task.step, task.dependsOn?.length || 0);
    graph.set(task.step, []);
  }

  // Build reverse graph (dependencies)
  for (const task of subTasks) {
    if (task.dependsOn) {
      for (const dep of task.dependsOn) {
        const depList = graph.get(dep) || [];
        depList.push(task.step);
        graph.set(dep, depList);
      }
    }
  }

  // Topological sort
  const queue: number[] = [];
  const result: SubTask[] = [];

  // Add tasks with no dependencies
  for (const [step, degree] of inDegree) {
    if (degree === 0) {
      queue.push(step);
    }
  }

  while (queue.length > 0) {
    const step = queue.shift()!;
    const task = taskMap.get(step);
    if (task) {
      result.push(task);
    }

    // Process dependents
    const dependents = graph.get(step) || [];
    for (const dependent of dependents) {
      const currentDegree = inDegree.get(dependent) || 0;
      inDegree.set(dependent, currentDegree - 1);
      if (currentDegree - 1 === 0) {
        queue.push(dependent);
      }
    }
  }

  // If we didn't process all tasks, there's a cycle (shouldn't happen with valid plans)
  if (result.length !== subTasks.length) {
    logger.warn('⚠️ Dependency resolution incomplete, possible cycle detected');
    // Return original order as fallback
    return subTasks.sort((a, b) => a.step - b.step);
  }

  return result;
}

/**
 * Execute structured extraction sub-task
 */
async function executeStructuredExtraction(
  subTask: SubTask,
  previousResults: SearchResult[],
  options: RecursiveRetrievalOptions
): Promise<{ entities: StructuredEntity[] }> {
  const entityType = subTask.metadata?.entityType || 'document';
  const extractionFields = subTask.metadata?.extractionFields || ['all_fields'];

  if (previousResults.length === 0) {
    logger.warn('⚠️ No previous results for extraction');
    return { entities: [] };
  }

  const extractionResult = await extractStructuredEntities(
    previousResults,
    entityType,
    extractionFields,
    subTask.searchQuery
  );

  return { entities: extractionResult.entities };
}

/**
 * Execute filtering sub-task
 */
async function executeFiltering(
  subTask: SubTask,
  previousEntities: StructuredEntity[],
  options: RecursiveRetrievalOptions
): Promise<{ filteredEntities: StructuredEntity[]; totalBefore: number; totalAfter: number; filteredOut: number }> {
  if (previousEntities.length === 0) {
    logger.warn('⚠️ No previous entities for filtering');
    return { filteredEntities: [], totalBefore: 0, totalAfter: 0, filteredOut: 0 };
  }

  const filterCriteria: FilterCriteria = {
    exactCodes: subTask.metadata?.filterCriteria?.exactCodes,
    semanticTerms: subTask.metadata?.filterCriteria?.semanticTerms
  };

  const filterResult = filterEntities(previousEntities, filterCriteria);

  return {
    filteredEntities: filterResult.filteredEntities,
    totalBefore: filterResult.totalBefore,
    totalAfter: filterResult.totalAfter,
    filteredOut: filterResult.filteredOut
  };
}

/**
 * Get previous entities for dependent sub-tasks
 */
function getPreviousEntities(
  subTask: SubTask,
  allEntities: StructuredEntity[][],
  executionOrder: SubTask[]
): StructuredEntity[] {
  if (!subTask.dependsOn || subTask.dependsOn.length === 0) {
    return [];
  }

  // Collect entities from all dependent steps
  const previousEntities: StructuredEntity[] = [];
  for (const depStep of subTask.dependsOn) {
    const depIndex = executionOrder.findIndex(st => st.step === depStep);
    if (depIndex >= 0 && depIndex < allEntities.length) {
      previousEntities.push(...allEntities[depIndex]);
    }
  }

  return previousEntities;
}

/**
 * Convert structured entities to chunks for LLM processing
 */
function convertEntitiesToChunks(
  entities: StructuredEntity[],
  originalChunks: SearchResult[]
): SearchResult[] {
  // Create chunks from entities for LLM formatting
  const entityChunks: SearchResult[] = [];

  for (const entity of entities) {
    // Build text representation of entity
    const entityText = buildEntityText(entity);

    // Find original chunk for metadata
    const originalChunk = originalChunks.find(c =>
      c.chunk_id === entity.sourceChunkId || c.doc_id === entity.sourceDocId
    ) || originalChunks[0];

    entityChunks.push({
      ...originalChunk,
      text: entityText,
      chunk_id: `entity_${entity.identifier}_${entity.sourceChunkId}`,
      score: entity.confidence
    });
  }

  return entityChunks;
}

/**
 * Build text representation of entity for LLM
 */
function buildEntityText(entity: StructuredEntity): string {
  const parts: string[] = [];
  parts.push(`${entity.entityType.toUpperCase()}: ${entity.identifier}`);

  for (const [field, value] of Object.entries(entity.fields)) {
    if (value !== undefined && value !== null) {
      parts.push(`${field}: ${value}`);
    }
  }

  return parts.join('\n');
}

/**
 * Build document summary from results
 */
function buildDocumentSummary(results: SearchResult[]): Array<{
  doc_id: string;
  doc_name: string;
  chunk_count: number;
  best_score: number;
}> {
  const docMap = new Map<string, {
    doc_id: string;
    doc_name: string;
    chunk_count: number;
    best_score: number;
  }>();

  for (const result of results) {
    const docId = result.doc_id || 'unknown';
    const docName = result.original_file_name || docId;
    const score = result.score || 0;

    if (docMap.has(docId)) {
      const existing = docMap.get(docId)!;
      existing.chunk_count += 1;
      existing.best_score = Math.max(existing.best_score, score);
    } else {
      docMap.set(docId, {
        doc_id: docId,
        doc_name: docName,
        chunk_count: 1,
        best_score: score
      });
    }
  }

  return Array.from(docMap.values())
    .sort((a, b) => b.best_score - a.best_score);
}

