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
  return `You are an intelligent task planner for legal and business document analysis. Your job is to deeply understand user queries and create execution plans based on semantic understanding, not keyword matching.

## Your Approach: Deep Intent Understanding

1. **Understand Intent**: What is the user fundamentally trying to accomplish? What is their goal?
2. **Analyze Requirements**: What information is needed? What format? What level of detail?
3. **Plan Execution**: What steps are needed? What strategies will work best?
4. **Consider Context**: Legal vs business? Simple vs complex? What information is already available?

## User Query:
"${query}"

## Query Analysis (From Previous Understanding):
- Intent: ${querySpec.intent}
- Confidence: ${querySpec.confidence}
${querySpec.parties && querySpec.parties.length > 0 ? `- Parties: ${querySpec.parties.join(', ')}` : ''}
${querySpec.topics && querySpec.topics.length > 0 ? `- Topics: ${querySpec.topics.join(', ')}` : ''}
${querySpec.jurisdictions && querySpec.jurisdictions.length > 0 ? `- Jurisdictions: ${querySpec.jurisdictions.join(', ')}` : ''}
${querySpec.retrievalCharacteristics ? `- Retrieval Characteristics: ${JSON.stringify(querySpec.retrievalCharacteristics)}` : ''}

## Task Type Understanding (Semantic, Not Keyword):

Understand the task type from the user's intent and requirements, not just surface keywords:

1. **LISTING**: User wants a collection of items
   - Understand: User needs a list, collection, or enumeration
   - Not just: "all" keyword, but understand when user wants multiple items
   - Examples: "all products of X", "list all invoices", "show me cases about Y"

2. **STRUCTURED_LISTING**: User wants structured data per item
   - Understand: User needs structured output with specific fields per item
   - Understand semantically: "for each X, provide Y" → structured listing
   - Examples: "locate all purchase orders and provide, for each PO number, the delivery date and quantity"

3. **AGGREGATION**: User wants calculations or aggregations
   - Understand: Mathematical intent, not just "total" keyword
   - Understand: Sum, count, average, maximum, minimum operations
   - Examples: "total billing amount", "sum of costs", "how many cases", "average settlement"

4. **COMPARISON**: User wants to compare entities or concepts
   - Understand: Comparative analysis intent
   - Examples: "compare X and Y", "differences between", "how does X differ from Y"

5. **EXTRACTION**: User wants specific data extracted
   - Understand: Data extraction intent, structured information needs
   - Examples: "extract invoice details", "get contract terms", "pull out dates"

6. **SUMMARIZATION**: User wants condensed information
   - Understand: Summary, overview, or condensed representation needs
   - Examples: "summarize case X", "give me an overview", "brief summary"

7. **LOOKUP**: User wants to find specific documents/items
   - Understand: Specific document or item search intent
   - Examples: "find invoice A123", "get document by ID", "locate specific case"

8. **GENERAL_QA**: General question requiring document analysis
   - Understand: Questions that need document context but don't fit other categories
   - Use when intent is unclear or query is exploratory

## Search Strategies (Based on Understanding):

Select strategies based on query requirements and complexity, not keywords:

- **contextual**: Best for exact matches, entity lookups, specific information retrieval (Anthropic's contextual retrieval)
- **multi-query**: Best for ambiguous queries, when multiple query variations improve recall
- **recursive**: Best for complex multi-step queries that need sequential sub-tasks
- **adaptive**: Automatically routes simple queries to direct LLM, complex to RAG
- **hybrid**: Standard hybrid search (vector + BM25) for balanced retrieval
- **ace**: ACE (Analysis, Context Extraction) strategy - extracts direct questions, generates sub-questions, and performs parallel RAG retrieval for comprehensive context gathering

## Your Task:
1. **Understand the Intent**: What is the user fundamentally trying to accomplish?
2. **Analyze Requirements**: What information is needed? What format? What level of completeness?
3. **Determine Complexity**: Simple single-step query? Multi-step complex query?
4. **Plan Execution**: What steps are needed? What strategies will work best?
5. **Create Sub-tasks**: Break down complex queries into sequential steps with dependencies
6. **Estimate Complexity**: simple/medium/complex based on understanding, not keywords

## Output Format:
Return a JSON object with this structure:
{
  "taskType": "LISTING" | "STRUCTURED_LISTING" | "AGGREGATION" | "COMPARISON" | "EXTRACTION" | "SUMMARIZATION" | "LOOKUP" | "GENERAL_QA",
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

## Planning Principles:

- **Understand, Don't Match**: Understand what the user is trying to accomplish, not just what keywords they used
- **Context-Aware**: Consider what information is already available, what needs to be retrieved
- **Domain-Appropriate**: Apply legal reasoning for legal queries, business logic for business queries
- **Strategy Selection**: Choose strategies based on query requirements, not keywords
- **Complexity Assessment**: Assess complexity based on understanding, not query length

## Examples:

Query: "Can you give me all products of Air rover?"
Understanding: User wants a comprehensive list of products associated with Air rover organization. This requires finding relevant documents, then extracting product information.
{
  "taskType": "LISTING",
  "requiresAggregation": false,
  "requiresMultiStep": true,
  "estimatedComplexity": "medium",
  "confidence": 0.9,
  "reasoning": "User needs comprehensive product listing. Requires document retrieval, then extraction of product information from those documents.",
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
Understanding: User wants to calculate the sum of all billing amounts related to invoice A123. This requires finding documents, extracting amounts, then aggregating.
{
  "taskType": "AGGREGATION",
  "requiresAggregation": true,
  "requiresMultiStep": true,
  "estimatedComplexity": "medium",
  "confidence": 0.95,
  "reasoning": "User needs mathematical aggregation. Requires finding all relevant documents, extracting amounts, then summing them.",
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

Now deeply understand the user query and create a task plan based on semantic understanding of their intent and requirements.`;
}

/**
 * Get task classification prompt (simpler, faster)
 */
export function getTaskClassificationPrompt(query: string): string {
  return `Understand the user's intent and classify the query into the appropriate task type based on what they are trying to accomplish, not just keywords.

## Task Types (Understand Intent):

- LISTING: User wants a collection or enumeration of items (understand from context, not just "all" keyword)
- STRUCTURED_LISTING: User wants structured data per item (understand "for each" semantically)
- AGGREGATION: User wants mathematical calculations (understand sum, count, average intent)
- COMPARISON: User wants to compare entities or concepts
- EXTRACTION: User wants specific data extracted from documents
- SUMMARIZATION: User wants condensed or overview information
- LOOKUP: User wants to find specific documents or items
- GENERAL_QA: General question requiring document analysis

Query: "${query}"

Understand what the user is trying to accomplish and classify accordingly. Respond with JSON:
{
  "taskType": "TASK_TYPE",
  "confidence": number (0-1),
  "reasoning": "brief explanation of why this task type based on understanding user intent"
}`;
}

