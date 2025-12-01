/**
 * Task Planning Prompts
 * 
 * Prompts for LLM-based task understanding and planning
 */

import { QuerySpec } from '../types/queryTransformation';
import { TaskType } from '../types/taskPlanning';

/**
 * Get task planning prompt
 */
export function getTaskPlanningPrompt(query: string, querySpec: QuerySpec): string {
  return `You are an intelligent task planner for a legal document AI assistant. Your job is to analyze user queries and create a structured task plan.

## User Query:
"${query}"

## Query Analysis:
- Intent: ${querySpec.intent}
- Confidence: ${querySpec.confidence}
${querySpec.parties && querySpec.parties.length > 0 ? `- Parties: ${querySpec.parties.join(', ')}` : ''}
${querySpec.topics && querySpec.topics.length > 0 ? `- Topics: ${querySpec.topics.join(', ')}` : ''}
${querySpec.jurisdictions && querySpec.jurisdictions.length > 0 ? `- Jurisdictions: ${querySpec.jurisdictions.join(', ')}` : ''}

## Task Types:
1. **LISTING**: User wants a list of items (e.g., "all products of X", "list all invoices")
2. **AGGREGATION**: User wants calculations (e.g., "total billing amount", "sum of costs")
3. **COMPARISON**: User wants to compare items (e.g., "compare X and Y", "differences")
4. **EXTRACTION**: User wants specific data extracted (e.g., "extract invoice details")
5. **SUMMARIZATION**: User wants a summary (e.g., "summarize case X")
6. **LOOKUP**: User wants to find a specific document/item (e.g., "find invoice A123")
7. **GENERAL_QA**: General question answering

## Search Strategies:
- **contextual**: Best for exact matches, entity lookups (Anthropic's contextual retrieval)
- **multi-query**: Best for ambiguous queries, generates multiple query variations
- **recursive**: Best for complex multi-step queries that need sub-tasks
- **adaptive**: Automatically routes simple queries to direct LLM, complex to RAG
- **hybrid**: Standard hybrid search (vector + BM25)
- **ace**: ACE (Analysis, Context Extraction) strategy - extracts direct questions, generates sub-questions, and performs parallel RAG retrieval for comprehensive context gathering

## Your Task:
1. Classify the task type
2. Determine if aggregation is needed (sum, count, average, etc.)
3. Determine if multiple steps are needed
4. Create sub-tasks with appropriate search strategies
5. Estimate complexity (simple/medium/complex)

## Output Format:
Return a JSON object with this structure:
{
  "taskType": "LISTING" | "AGGREGATION" | "COMPARISON" | "EXTRACTION" | "SUMMARIZATION" | "LOOKUP" | "GENERAL_QA",
  "requiresAggregation": boolean,
  "requiresMultiStep": boolean,
  "estimatedComplexity": "simple" | "medium" | "complex",
  "confidence": number (0-1),
  "reasoning": "brief explanation",
  "subTasks": [
    {
      "step": number,
      "description": "what this step does",
      "searchQuery": "optimized search query for this step",
      "searchStrategy": "contextual" | "multi-query" | "recursive" | "adaptive" | "hybrid" | "ace",
      "extractionNeeded": boolean,
      "aggregationNeeded": boolean,
      "dependsOn": [step numbers this depends on]
    }
  ]
}

## Examples:

Query: "Can you give me all products of Air rover?"
{
  "taskType": "LISTING",
  "requiresAggregation": false,
  "requiresMultiStep": true,
  "estimatedComplexity": "medium",
  "confidence": 0.9,
  "reasoning": "Need to find documents mentioning Air rover, then extract all product mentions",
  "subTasks": [
    {
      "step": 1,
      "description": "Find documents mentioning Air rover organization",
      "searchQuery": "Air rover organization company",
      "searchStrategy": "contextual",
      "extractionNeeded": false,
      "aggregationNeeded": false,
      "dependsOn": []
    },
    {
      "step": 2,
      "description": "Extract all product mentions from found documents",
      "searchQuery": "Air rover products services offerings",
      "searchStrategy": "multi-query",
      "extractionNeeded": true,
      "aggregationNeeded": false,
      "dependsOn": [1]
    }
  ]
}

Query: "Total billing amount from invoice A123"
{
  "taskType": "AGGREGATION",
  "requiresAggregation": true,
  "requiresMultiStep": true,
  "estimatedComplexity": "medium",
  "confidence": 0.95,
  "reasoning": "Need to find all documents with invoice A123, extract amounts, then sum them",
  "subTasks": [
    {
      "step": 1,
      "description": "Find all documents mentioning invoice A123",
      "searchQuery": "invoice A123",
      "searchStrategy": "contextual",
      "extractionNeeded": false,
      "aggregationNeeded": false,
      "dependsOn": []
    },
    {
      "step": 2,
      "description": "Extract billing amounts from all found documents",
      "searchQuery": "invoice A123 billing amount total",
      "searchStrategy": "contextual",
      "extractionNeeded": true,
      "aggregationNeeded": false,
      "dependsOn": [1]
    },
    {
      "step": 3,
      "description": "Sum all extracted amounts",
      "searchQuery": "",
      "searchStrategy": "hybrid",
      "extractionNeeded": false,
      "aggregationNeeded": true,
      "dependsOn": [2]
    }
  ]
}

Now analyze the user query and create a task plan.`;
}

/**
 * Get task classification prompt (simpler, faster)
 */
export function getTaskClassificationPrompt(query: string): string {
  return `Classify the following query into one of these task types:

- LISTING: User wants a list of items
- AGGREGATION: User wants calculations (sum, count, average)
- COMPARISON: User wants to compare items
- EXTRACTION: User wants specific data extracted
- SUMMARIZATION: User wants a summary
- LOOKUP: User wants to find a specific document/item
- GENERAL_QA: General question answering

Query: "${query}"

Respond with JSON:
{
  "taskType": "TASK_TYPE",
  "confidence": number (0-1),
  "reasoning": "brief explanation"
}`;
}

