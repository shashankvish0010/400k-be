/**
 * Task Planning Service
 * 
 * Analyzes user queries and creates structured task plans with sub-tasks
 */

import { QuerySpec, ConversationContext } from '../types/queryTransformation';
import { TaskPlan, TaskType, SubTask, TaskPlanningResult, RetrievalStrategy } from '../types/taskPlanning';
import { getTaskPlanningPrompt, getTaskClassificationPrompt } from '../prompts/taskPlanningPrompts';
import { callWithRetry } from '../utils/llmClient';
import { ChatResponse } from './aiService';
import logger from '../utils/logger';
// Lazy import to avoid circular dependencies
let aiService: any = null;
async function getAIService() {
  if (!aiService) {
    const aiServiceModule = await import('./aiService');
    aiService = aiServiceModule.default || aiServiceModule;
  }
  return aiService;
}

/**
 * Main task planning function
 */
export async function planTask(
  query: string,
  querySpec: QuerySpec,
  context?: ConversationContext
): Promise<TaskPlan> {
  logger.info('📋 Starting task planning:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    intent: querySpec.intent,
    confidence: querySpec.confidence
  });

  try {
    // Check for filter refinements first
    const conversationHistory = context?.recentMessages?.map(m => ({
      type: m.type,
      content: m.content
    })) || [];
    const filterRefinement = detectFilterRefinement(query, conversationHistory);
    
    if (filterRefinement.isRefinement) {
      logger.info('🔄 Detected filter refinement query');
      return createFilterRefinementPlan(query, querySpec, filterRefinement.refinementType!);
    }
    
    // Check for document reference queries
    const docReference = detectDocumentReferenceQuery(query, context);
    if (docReference.isDocumentReference && docReference.shouldTriggerRAG) {
      logger.info('📄 Detected document reference query without doc in memory, treating as retrieval task');
      // Override task type to APPEARANCE_REQUIREMENT or COMPLEX_FACT
      const taskType = query.toLowerCase().includes('appear') || query.toLowerCase().includes('examination')
        ? 'APPEARANCE_REQUIREMENT'
        : 'COMPLEX_FACT';
      querySpec.taskType = taskType;
    }
    
    // Check for relationship queries
    const relationship = detectRelationshipQuery(query, querySpec);
    if (relationship.isRelationship) {
      logger.info('🔗 Detected relationship query', { entities: relationship.entities });
      querySpec.taskType = 'RELATIONSHIP';
      querySpec.mustHaveEntities = relationship.entities;
    }
    
    // Check for temporal queries (now async LLM-based)
    const { detectTemporalQuery } = await import('./temporalReasoningService');
    const temporalDetection = await detectTemporalQuery(query, querySpec);
    if (temporalDetection.isTemporal && temporalDetection.temporalQuery) {
      logger.info('🕐 Detected temporal query', { 
        type: temporalDetection.temporalQuery.type,
        anchorEvent: temporalDetection.temporalQuery.anchorEvent
      });
      // Store temporal query info in querySpec for later use
      // Use notes field to store temporal query info (since temporalQuery doesn't exist on QuerySpec type)
      if (temporalDetection.temporalQuery) {
        querySpec.notes = JSON.stringify({ temporalQuery: temporalDetection.temporalQuery });
      }
    }
    
    // Use LLM to create task plan
    const taskType = querySpec.taskType || await classifyTaskType(query, querySpec, context);
    const retrievalStrategy = mapTaskTypeToStrategy(taskType, querySpec);
    
    // Create sub-tasks based on task type
    let subTasks: SubTask[] = [];
    if (taskType === 'STRUCTURED_LISTING') {
      // Ensure needsStructuredOutput is set for structured listing queries
      if (!querySpec.retrievalCharacteristics) {
        querySpec.retrievalCharacteristics = {
          requiresExhaustiveRetrieval: true,
          needsStructuredOutput: true,
          deterministicSort: false,
          disableQueryExpansion: false
        };
      } else {
        querySpec.retrievalCharacteristics.needsStructuredOutput = true;
        querySpec.retrievalCharacteristics.requiresExhaustiveRetrieval = true;
      }
      
      // Generate sequential sub-tasks for structured listing queries
      subTasks = await generateStructuredListingSubTasks(query, querySpec);
    } else if (retrievalStrategy === RetrievalStrategy.ACE_COMPLEX) {
      // For ACE, create a single sub-task that will trigger ACE decomposition
      subTasks = [{
        step: 1,
        description: 'Gather context using ACE strategy (decomposition handled by ACE)',
        searchQuery: querySpec.query_text || query,
        searchStrategy: 'ace',
        extractionNeeded: false,
        aggregationNeeded: false,
        dependsOn: []
      }];
    } else {
      // For other strategies, generate sub-tasks normally
      subTasks = await generateSubTasks(taskType, query, querySpec);
    }
    
    const plan: TaskPlan = {
      taskType,
      subTasks,
      requiresAggregation: subTasks.some(st => st.aggregationNeeded),
      requiresMultiStep: subTasks.length > 1,
      estimatedComplexity: estimateComplexity({ taskType, subTasks } as TaskPlan),
      confidence: querySpec.confidence,
      reasoning: `Task type: ${taskType}, Strategy: ${retrievalStrategy}, ${subTasks.length} sub-task(s)`,
      retrievalStrategy
    };

    // Validate plan
    if (!validateTaskPlan(plan)) {
      logger.warn('⚠️ Task plan validation failed, using fallback');
      return createFallbackPlan(query, querySpec);
    }

    logger.info('✅ Task plan created:', {
      taskType: plan.taskType,
      retrievalStrategy: plan.retrievalStrategy,
      subTasks: plan.subTasks.length,
      complexity: plan.estimatedComplexity,
      requiresAggregation: plan.requiresAggregation
    });

    return plan;
  } catch (error) {
    logger.error('❌ Task planning failed:', error);
    return createFallbackPlan(query, querySpec);
  }
}

/**
 * Map task type to retrieval strategy
 */
function mapTaskTypeToStrategy(taskType: TaskType, querySpec: QuerySpec): RetrievalStrategy {
  if (taskType === 'STRUCTURED_LISTING') {
    // Structured listing requires recursive execution with sequential sub-tasks
    return RetrievalStrategy.ACE_COMPLEX; // Use ACE for comprehensive retrieval, then sequential processing
  }
  if (taskType === 'LISTING') {
    return RetrievalStrategy.SIMPLE_HYBRID;
  }
  if (taskType === 'FACT' || taskType === 'RELATIONSHIP') {
    return RetrievalStrategy.PRIMARY_MULTI_QUERY;
  }
  // For COMPLEX_FACT, only use ACE if:
  // - Confidence is low (< 0.7), OR
  // - Query is long (> 20 words), OR
  // - Query explicitly marked as complex
  if (taskType === 'COMPLEX_FACT') {
    const queryLength = (querySpec.query_text?.split(/\s+/).length || 0);
    const isComplex = (querySpec.confidence || 1) < 0.7 || 
                      queryLength > 20 ||
                      querySpec.notes?.toLowerCase().includes('complex');
    return isComplex ? RetrievalStrategy.ACE_COMPLEX : RetrievalStrategy.PRIMARY_MULTI_QUERY;
  }
  // APPEARANCE_REQUIREMENT always uses ACE (complex queries about appearances)
  if (taskType === 'APPEARANCE_REQUIREMENT') {
    return RetrievalStrategy.ACE_COMPLEX;
  }
  // Default to PRIMARY_MULTI_QUERY for other types
  return RetrievalStrategy.PRIMARY_MULTI_QUERY;
}

/**
 * Classify task type using semantic LLM understanding (no keyword-based heuristics)
 */
async function classifyTaskType(
  query: string,
  querySpec: QuerySpec,
  context?: ConversationContext
): Promise<TaskType> {
  // Always use LLM for semantic understanding - no keyword-based heuristics
  try {
    const service = await getAIService();
    const prompt = getTaskClassificationPrompt(query);
    
    // Use OpenAI classification model explicitly (never rely on AI_TYPE default)
    const classificationModel =
      process.env.CLASSIFICATION_MODEL ||
      process.env.OPENAI_MODEL ||
      'gpt-4o-mini';
    
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        model: classificationModel,
        maxTokens: 200,
        temperature: 0.1,
        operation: 'classification'
      }),
      'task classification',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const taskType = parsed.taskType as TaskType;
      
      // Validate task type
      const validTypes: TaskType[] = [
        'LISTING', 'STRUCTURED_LISTING', 'AGGREGATION', 'COMPARISON', 'EXTRACTION', 'SUMMARIZATION', 'LOOKUP', 'GENERAL_QA',
        'FACT', 'RELATIONSHIP', 'APPEARANCE_REQUIREMENT', 'FILTER_REFINEMENT', 'SORT_REFINEMENT', 'COMPLEX_FACT'
      ];
      if (validTypes.includes(taskType)) {
        logger.info('✅ LLM classification successful', { taskType, model: classificationModel, confidence: parsed.confidence });
        return taskType;
      }
    }
  } catch (error) {
    logger.warn('Failed to classify task type with LLM, using fallback:', error);
  }

  // Fallback: Use GENERAL_QA with lower confidence (semantic fallback, not keyword-based)
  // This is still better than keyword matching as it acknowledges uncertainty
  logger.warn('⚠️ Using GENERAL_QA fallback due to LLM classification failure');
  return 'GENERAL_QA';
}

/**
 * Generate sub-tasks based on task type
 */
async function generateSubTasks(
  taskType: TaskType,
  query: string,
  querySpec: QuerySpec
): Promise<SubTask[]> {
  try {
    const service = await getAIService();
    const prompt = getTaskPlanningPrompt(query, querySpec);
    
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        maxTokens: 2000,
        temperature: 0.2
      }),
      'task planning',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    const jsonMatch = response.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      
      if (parsed.subTasks && Array.isArray(parsed.subTasks)) {
        return parsed.subTasks.map((st: any, index: number) => ({
          step: st.step || index + 1,
          description: st.description || '',
          searchQuery: st.searchQuery || query,
          searchStrategy: st.searchStrategy || 'hybrid',
          extractionNeeded: st.extractionNeeded || false,
          aggregationNeeded: st.aggregationNeeded || false,
          dependsOn: st.dependsOn || [],
          metadata: st.metadata
        }));
      }
    }
  } catch (error) {
    logger.warn('Failed to generate sub-tasks with LLM:', error);
  }

  // Fallback: generate simple sub-tasks
  return generateSubTasksHeuristic(taskType, query, querySpec);
}

/**
 * Heuristic sub-task generation
 * Enhanced to recognize queries asking for multiple answer types
 */
function generateSubTasksHeuristic(
  taskType: TaskType,
  query: string,
  querySpec: QuerySpec
): SubTask[] {
  const subTasks: SubTask[] = [];
  const queryLower = query.toLowerCase();

  // Detect queries asking for "when and in what manner" or multiple event types
  const asksForMultipleEventTypes = (
    (queryLower.includes('when') && (queryLower.includes('appear') || queryLower.includes('summon'))) ||
    (queryLower.includes('appear') && (queryLower.includes('examination') || queryLower.includes('deposition'))) ||
    (queryLower.includes('appear') && queryLower.includes('court'))
  );

  // If query asks for multiple event types, create sub-tasks for each
  if (asksForMultipleEventTypes) {
    logger.info('🔍 Detected query asking for multiple event types, creating specialized sub-tasks');
    
    // Sub-task 1: Find court appearance dates and methods
    subTasks.push({
      step: 1,
      description: 'Find court appearance dates and methods (subpoenas, hearings, trials)',
      searchQuery: `${querySpec.query_text || query} court appearance subpoena hearing trial`,
      searchStrategy: 'contextual',
      extractionNeeded: true,
      aggregationNeeded: false,
      dependsOn: []
    });

    // Sub-task 2: Find examination/deposition dates and methods
    subTasks.push({
      step: 2,
      description: 'Find examination/deposition dates and methods (discovery, testimony)',
      searchQuery: `${querySpec.query_text || query} examination deposition discovery testimony`,
      searchStrategy: 'contextual',
      extractionNeeded: true,
      aggregationNeeded: false,
      dependsOn: []
    });

    return subTasks;
  }

  switch (taskType) {
    case 'LISTING':
      subTasks.push({
        step: 1,
        description: 'Find documents relevant to the query',
        searchQuery: querySpec.query_text || query,
        searchStrategy: 'contextual',
        extractionNeeded: true,
        aggregationNeeded: false,
        dependsOn: []
      });
      break;

    case 'AGGREGATION':
      subTasks.push({
        step: 1,
        description: 'Find all relevant documents',
        searchQuery: querySpec.query_text || query,
        searchStrategy: 'contextual',
        extractionNeeded: false,
        aggregationNeeded: false,
        dependsOn: []
      });
      subTasks.push({
        step: 2,
        description: 'Extract values to aggregate',
        searchQuery: querySpec.query_text || query,
        searchStrategy: 'contextual',
        extractionNeeded: true,
        aggregationNeeded: false,
        dependsOn: [1]
      });
      subTasks.push({
        step: 3,
        description: 'Perform aggregation',
        searchQuery: '',
        searchStrategy: 'hybrid',
        extractionNeeded: false,
        aggregationNeeded: true,
        dependsOn: [2]
      });
      break;

    case 'LOOKUP':
      subTasks.push({
        step: 1,
        description: 'Find specific document or item',
        searchQuery: querySpec.query_text || query,
        searchStrategy: 'contextual',
        extractionNeeded: false,
        aggregationNeeded: false,
        dependsOn: []
      });
      break;

    default:
      subTasks.push({
        step: 1,
        description: 'Search and retrieve relevant information',
        searchQuery: querySpec.query_text || query,
        searchStrategy: 'hybrid',
        extractionNeeded: false,
        aggregationNeeded: false,
        dependsOn: []
      });
  }

  return subTasks;
}

/**
 * Generate sequential sub-tasks for structured listing queries
 * Example: "Locate all purchase orders... and provide, for each PO number, the delivery date..."
 */
async function generateStructuredListingSubTasks(
  query: string,
  querySpec: QuerySpec
): Promise<SubTask[]> {
  const subTasks: SubTask[] = [];
  const queryLower = query.toLowerCase();
  
  // Detect entity type (purchase orders, invoices, contracts, etc.)
  let entityType = 'document';
  let entityPlural = 'documents';
  if (queryLower.includes('purchase order') || queryLower.includes('po ')) {
    entityType = 'purchase_order';
    entityPlural = 'purchase orders';
  } else if (queryLower.includes('invoice')) {
    entityType = 'invoice';
    entityPlural = 'invoices';
  } else if (queryLower.includes('contract')) {
    entityType = 'contract';
    entityPlural = 'contracts';
  }
  
  // Extract filter criteria (specifications, codes, etc.)
  const characteristics = querySpec.retrievalCharacteristics;
  const exactCodes = characteristics?.hasExactCodes || [];
  const filterTerms: string[] = [];
  
  // Extract semantic filter terms (screws, bolts, etc.)
  const semanticFilters = query
    .split(/\s+(?:with|referencing|containing|including)\s+/i)
    .slice(1)
    .join(' ')
    .split(/\s+(?:and|or)\s+/i)
    .filter(term => term.length > 2 && !exactCodes.some(code => term.includes(code)));
  
  filterTerms.push(...semanticFilters);
  
  // Step 1: Retrieve all relevant documents (exhaustive retrieval)
  subTasks.push({
    step: 1,
    description: `Retrieve all ${entityPlural} matching the query criteria`,
    searchQuery: querySpec.query_text || query,
    searchStrategy: 'ace', // Use ACE for comprehensive retrieval
    extractionNeeded: false,
    aggregationNeeded: false,
    filteringNeeded: false,
    structuredExtractionNeeded: false,
    formattingNeeded: false,
    dependsOn: [],
    metadata: {
      exhaustiveRetrieval: true,
      entityType
    }
  });
  
  // Step 2: Extract all entity instances (PO numbers, invoice numbers, etc.)
  subTasks.push({
    step: 2,
    description: `Extract all ${entityPlural} identifiers and basic information`,
    searchQuery: '', // No search, uses results from step 1
    searchStrategy: 'hybrid', // Not used, but required
    extractionNeeded: true,
    aggregationNeeded: false,
    filteringNeeded: false,
    structuredExtractionNeeded: true,
    formattingNeeded: false,
    dependsOn: [1],
    metadata: {
      entityType,
      extractionFields: ['identifier', 'basic_info']
    }
  });
  
  // Step 3: Filter entities by criteria (if filters exist)
  if (exactCodes.length > 0 || filterTerms.length > 0) {
    subTasks.push({
      step: 3,
      description: `Filter ${entityPlural} by specification codes and criteria`,
      searchQuery: '', // No search, uses results from step 2
      searchStrategy: 'hybrid', // Not used, but required
      extractionNeeded: false,
      aggregationNeeded: false,
      filteringNeeded: true,
      structuredExtractionNeeded: false,
      formattingNeeded: false,
      dependsOn: [2],
      metadata: {
        entityType,
        filterCriteria: {
          exactCodes,
          semanticTerms: filterTerms
        }
      }
    });
  }
  
  // Step 4: Extract structured data per entity (delivery dates, quantities, etc.)
  // Detect what fields to extract from "provide, for each X, Y"
  const extractionFields: string[] = [];
  if (queryLower.includes('delivery date') || queryLower.includes('delivery')) {
    extractionFields.push('deliveryDate');
  }
  if (queryLower.includes('quantity') || queryLower.includes('qty') || queryLower.includes('amount')) {
    extractionFields.push('quantity');
  }
  if (queryLower.includes('total')) {
    extractionFields.push('total');
  }
  if (queryLower.includes('date')) {
    extractionFields.push('date');
  }
  if (queryLower.includes('specification') || queryLower.includes('spec')) {
    extractionFields.push('specification');
  }
  
  const filterStep = exactCodes.length > 0 || filterTerms.length > 0 ? 3 : 2;
  
  subTasks.push({
    step: filterStep + 1,
    description: `Extract structured data fields for each ${entityType}`,
    searchQuery: '', // No search, uses results from previous step
    searchStrategy: 'hybrid', // Not used, but required
    extractionNeeded: false,
    aggregationNeeded: false,
    filteringNeeded: false,
    structuredExtractionNeeded: true,
    formattingNeeded: false,
    dependsOn: [filterStep],
    metadata: {
      entityType,
      extractionFields: extractionFields.length > 0 ? extractionFields : ['all_fields']
    }
  });
  
  // Step 5: Format as structured output
  subTasks.push({
    step: filterStep + 2,
    description: `Format extracted data as structured table/list`,
    searchQuery: '', // No search, uses results from previous step
    searchStrategy: 'hybrid', // Not used, but required
    extractionNeeded: false,
    aggregationNeeded: false,
    filteringNeeded: false,
    structuredExtractionNeeded: false,
    formattingNeeded: true,
    dependsOn: [filterStep + 1],
    metadata: {
      entityType,
      outputFormat: 'structured_table'
    }
  });
  
  logger.info('✅ Generated structured listing sub-tasks:', {
    entityType,
    steps: subTasks.length,
    extractionFields,
    hasFilters: exactCodes.length > 0 || filterTerms.length > 0
  });
  
  return subTasks;
}

/**
 * Detect filter refinement queries
 */
function detectFilterRefinement(
  query: string,
  conversationHistory: Array<{ type: string; content: string }>
): { isRefinement: boolean; refinementType: 'FILTER_REFINEMENT' | 'SORT_REFINEMENT' | null } {
  const lowerQuery = query.toLowerCase();
  const filterKeywords = ['only show', 'just show', 'filter out', 'exclude', 'remove'];
  const sortKeywords = ['sort by', 'order by', 'arrange by'];
  
  // Check if previous query exists and was a LISTING
  const hasPreviousListing = conversationHistory.length >= 2 && 
    conversationHistory[conversationHistory.length - 2].type === 'user';
  
  if (filterKeywords.some(kw => lowerQuery.includes(kw))) {
    return { isRefinement: true, refinementType: 'FILTER_REFINEMENT' };
  }
  if (sortKeywords.some(kw => lowerQuery.includes(kw))) {
    return { isRefinement: true, refinementType: 'SORT_REFINEMENT' };
  }
  return { isRefinement: false, refinementType: null };
}

/**
 * Detect "According to the notice..." patterns
 */
function detectDocumentReferenceQuery(
  query: string,
  memoryContext?: ConversationContext
): { isDocumentReference: boolean; docType?: string; shouldTriggerRAG: boolean } {
  const lowerQuery = query.toLowerCase();
  const docReferencePatterns = [
    /according to the (notice|order|email|agreement|document|contract)/i,
    /under the (notice|order|email|agreement|document|contract)/i,
    /in the (notice|order|email|agreement|document|contract)/i
  ];
  
  const match = docReferencePatterns.find(pattern => pattern.test(query));
  if (!match) {
    return { isDocumentReference: false, shouldTriggerRAG: false };
  }
  
  const docTypeMatch = query.match(/(notice|order|email|agreement|document|contract)/i);
  const docType = docTypeMatch ? docTypeMatch[1].toLowerCase() : undefined;
  
  // Check if document type exists in memory
  const hasDocInMemory = memoryContext?.activeDocuments?.some(
    doc => doc.docName?.toLowerCase().includes(docType || '')
  ) || false;
  
  // If no such doc in memory, trigger RAG
  return {
    isDocumentReference: true,
    docType,
    shouldTriggerRAG: !hasDocInMemory
  };
}

/**
 * Detect relationship queries
 */
function detectRelationshipQuery(
  query: string,
  querySpec: QuerySpec
): { isRelationship: boolean; entities: string[] } {
  const lowerQuery = query.toLowerCase();
  const relationshipKeywords = ['contact', 'involvement', 'relationship', 'dealings', 'communications', 'between'];
  
  const hasRelationshipKeyword = relationshipKeywords.some(kw => lowerQuery.includes(kw));
  
  // Extract entities from parties or query
  const entities: string[] = [];
  if (querySpec.parties && querySpec.parties.length >= 2) {
    entities.push(...querySpec.parties);
  } else {
    // Try to extract two entities from query (heuristic)
    const entityPattern = /([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/g;
    const matches = query.match(entityPattern);
    if (matches && matches.length >= 2) {
      entities.push(...matches.slice(0, 2));
    }
  }
  
  return {
    isRelationship: hasRelationshipKeyword && entities.length >= 2,
    entities
  };
}

/**
 * Create filter refinement plan
 */
function createFilterRefinementPlan(
  query: string,
  querySpec: QuerySpec,
  refinementType: 'FILTER_REFINEMENT' | 'SORT_REFINEMENT'
): TaskPlan {
  return {
    taskType: refinementType,
    subTasks: [{
      step: 1,
      description: `Apply ${refinementType.toLowerCase().replace('_', ' ')} to previous results`,
      searchQuery: querySpec.query_text || query,
      searchStrategy: 'hybrid',
      extractionNeeded: false,
      aggregationNeeded: false,
      dependsOn: []
    }],
    requiresAggregation: false,
    requiresMultiStep: false,
    estimatedComplexity: 'simple',
    confidence: querySpec.confidence || 0.8,
    reasoning: `Filter refinement: ${refinementType}`,
    retrievalStrategy: RetrievalStrategy.SIMPLE_HYBRID
  };
}

/**
 * Estimate task complexity
 */
function estimateComplexity(taskPlan: TaskPlan): 'simple' | 'medium' | 'complex' {
  const { taskType, subTasks, requiresAggregation } = taskPlan;

  // Simple: single step, no aggregation
  if (subTasks.length === 1 && !requiresAggregation) {
    return 'simple';
  }

  // Complex: many steps, aggregation, or complex task types
  if (subTasks.length > 3 || requiresAggregation || 
      taskType === 'COMPARISON' || taskType === 'AGGREGATION') {
    return 'complex';
  }

  // Medium: everything else
  return 'medium';
}

/**
 * Validate task plan
 */
function validateTaskPlan(plan: TaskPlan): boolean {
  // Check required fields
  if (!plan.taskType || !plan.subTasks || plan.subTasks.length === 0) {
    return false;
  }

  // Validate sub-tasks
  for (const subTask of plan.subTasks) {
    if (!subTask.step || !subTask.description) {
      return false;
    }
    
    // searchQuery is only required for independent sub-tasks (no dependencies)
    // Dependent sub-tasks (with dependsOn) may have empty searchQuery as they use results from previous steps
    if (!subTask.dependsOn || subTask.dependsOn.length === 0) {
      // Independent sub-task must have a searchQuery
      if (!subTask.searchQuery) {
        logger.warn(`Sub-task ${subTask.step} is independent but has no searchQuery`);
        return false;
      }
    }
    // Dependent sub-tasks can have empty searchQuery - they'll use results from dependsOn steps
    
    // Validate dependencies
    if (subTask.dependsOn) {
      for (const dep of subTask.dependsOn) {
        if (dep >= subTask.step) {
          logger.warn('Invalid dependency: sub-task depends on future step');
          return false;
        }
      }
    }
  }

  // Check step numbering
  const steps = plan.subTasks.map(st => st.step).sort((a, b) => a - b);
  for (let i = 0; i < steps.length; i++) {
    if (steps[i] !== i + 1) {
      logger.warn('Invalid step numbering in task plan');
      return false;
    }
  }

  return true;
}

/**
 * Create fallback task plan
 */
function createFallbackPlan(query: string, querySpec: QuerySpec): TaskPlan {
  return {
    taskType: 'GENERAL_QA',
    subTasks: [{
      step: 1,
      description: 'Search and retrieve relevant information',
      searchQuery: querySpec.query_text || query,
      searchStrategy: 'hybrid',
      extractionNeeded: false,
      aggregationNeeded: false,
      dependsOn: []
    }],
    requiresAggregation: false,
    requiresMultiStep: false,
    estimatedComplexity: 'simple',
    confidence: 0.5,
    reasoning: 'Fallback plan: single-step general query'
  };
}


