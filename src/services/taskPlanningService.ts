/**
 * Task Planning Service
 * 
 * Analyzes user queries and creates structured task plans with sub-tasks
 */

import { QuerySpec, ConversationContext } from '../types/queryTransformation';
import { TaskPlan, TaskType, SubTask, TaskPlanningResult } from '../types/taskPlanning';
import { getTaskPlanningPrompt, getTaskClassificationPrompt } from '../prompts/taskPlanningPrompts';
import { callWithRetry } from '../utils/llmClient';
import { ChatResponse } from './aiService';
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
    // Use LLM to create task plan
    const taskType = await classifyTaskType(query, querySpec);
    const subTasks = await generateSubTasks(taskType, query, querySpec);
    
    const plan: TaskPlan = {
      taskType,
      subTasks,
      requiresAggregation: subTasks.some(st => st.aggregationNeeded),
      requiresMultiStep: subTasks.length > 1,
      estimatedComplexity: estimateComplexity({ taskType, subTasks } as TaskPlan),
      confidence: querySpec.confidence,
      reasoning: `Task type: ${taskType}, ${subTasks.length} sub-task(s)`
    };

    // Validate plan
    if (!validateTaskPlan(plan)) {
      logger.warn('⚠️ Task plan validation failed, using fallback');
      return createFallbackPlan(query, querySpec);
    }

    logger.info('✅ Task plan created:', {
      taskType: plan.taskType,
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
 * Classify task type using LLM
 */
async function classifyTaskType(
  query: string,
  querySpec: QuerySpec
): Promise<TaskType> {
  try {
    const service = await getAIService();
    const prompt = getTaskClassificationPrompt(query);
    
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'user', content: prompt }
      ], {
        maxTokens: 200,
        temperature: 0.1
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
      const validTypes: TaskType[] = ['LISTING', 'AGGREGATION', 'COMPARISON', 'EXTRACTION', 'SUMMARIZATION', 'LOOKUP', 'GENERAL_QA'];
      if (validTypes.includes(taskType)) {
        return taskType;
      }
    }
  } catch (error) {
    logger.warn('Failed to classify task type with LLM:', error);
  }

  // Fallback: heuristic classification
  return classifyTaskTypeHeuristic(query, querySpec);
}

/**
 * Heuristic task type classification
 */
function classifyTaskTypeHeuristic(
  query: string,
  querySpec: QuerySpec
): TaskType {
  const lowerQuery = query.toLowerCase();
  
  // Aggregation keywords
  if (lowerQuery.includes('total') || lowerQuery.includes('sum') || 
      lowerQuery.includes('calculate') || lowerQuery.includes('aggregate')) {
    return 'AGGREGATION';
  }
  
  // Listing keywords
  if (lowerQuery.includes('all ') || lowerQuery.includes('list ') || 
      lowerQuery.includes('show all') || lowerQuery.includes('every')) {
    return 'LISTING';
  }
  
  // Comparison keywords
  if (lowerQuery.includes('compare') || lowerQuery.includes('difference') || 
      lowerQuery.includes('versus') || lowerQuery.includes('vs')) {
    return 'COMPARISON';
  }
  
  // Extraction keywords
  if (lowerQuery.includes('extract') || lowerQuery.includes('get ') || 
      lowerQuery.includes('retrieve')) {
    return 'EXTRACTION';
  }
  
  // Summarization keywords
  if (lowerQuery.includes('summarize') || lowerQuery.includes('summary') || 
      lowerQuery.includes('brief') || lowerQuery.includes('overview')) {
    return 'SUMMARIZATION';
  }
  
  // Lookup keywords
  if (lowerQuery.includes('find ') || lowerQuery.includes('search for') || 
      lowerQuery.includes('locate') || querySpec.doc_refs?.length) {
    return 'LOOKUP';
  }
  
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
 */
function generateSubTasksHeuristic(
  taskType: TaskType,
  query: string,
  querySpec: QuerySpec
): SubTask[] {
  const subTasks: SubTask[] = [];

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
    if (!subTask.step || !subTask.description || !subTask.searchQuery) {
      return false;
    }
    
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

