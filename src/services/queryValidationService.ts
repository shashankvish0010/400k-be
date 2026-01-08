/**
 * Query Validation Service
 * 
 * Acts as a gatekeeper to validate user queries before they enter the main processing pipeline.
 * Detects and handles invalid queries:
 * - Internal operations questions (how the platform/backend works)
 * - PDF write/edit operations (system is read-only)
 */

import { callWithRetry } from '../utils/llmClient';
import { getDefaultModel } from '../utils/modelUtils';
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
 * Query validation result
 */
export interface QueryValidationResult {
  isValid: boolean;
  reason?: string;
  response?: string; // User-friendly response for invalid queries
  category?: 'internal_operations' | 'write_operation' | 'other';
}

/**
 * Get query validation prompt
 */
function getValidationPrompt(): string {
  return `You are a query validator for a legal document AI assistant. Your job is to semantically understand the user's intent and determine if a query is valid for the system to process.

## CRITICAL: Semantic Understanding Over Keyword Matching

You MUST understand the MEANING and INTENT of the query, not just match keywords. Analyze:
1. **What is the user trying to modify?** (the target of the action)
2. **What is the user trying to do?** (the action itself)
3. **What is the context?** (conversation history, previous queries)

## Invalid Query Categories (ONLY 2):

### 1. Internal Operations Questions (INVALID)
Questions asking about how THE PLATFORM/BACKEND/SYSTEM works internally:
- "How does this platform work?"
- "How do you work?" (referring to the AI/system)
- "What is your architecture?"
- "How is the backend implemented?"
- "What technology stack do you use?"
- "How does your system process queries?"
- Any question about internal business logic or technical implementation of THE PLATFORM

### 2. Document/File Write/Edit Operations (INVALID)
Direct requests to modify, edit, write, delete, or create DOCUMENTS or FILES themselves:
- "Can you edit this PDF?"
- "Can you modify this document?"
- "Can you write to this file?"
- "Can you delete this document?"
- "Can you update this document?"
- "Can you create a new document?"
- "Remove this page from the PDF"
- "Change the text in this document"
- Any direct request to perform write/edit operations ON DOCUMENTS OR FILES

**Key Distinction**: The target is a DOCUMENT or FILE that exists in the system.

## Valid Queries (ALL OTHER QUERIES):

### Query Modifications and Refinements (VALID)
Requests to modify or refine SEARCH QUERIES, SEARCH CRITERIA, or SEARCH REQUIREMENTS:
- "Get rid of the requirement of the greeting 'hello representative Ahn'"
- "Remove the requirement that emails start with 'hello'"
- "Drop the filter for court orders"
- "Change the date range to 2023"
- "Modify the search to exclude invoices"
- "Update the query to not require that phrase"
- "Remove that condition from the search"
- "Don't require emails to start with that anymore"

**Key Distinction**: The target is a SEARCH QUERY, SEARCH CRITERIA, or SEARCH REQUIREMENT, NOT a document.

### Other Valid Queries:
- Questions about document content (including follow-up questions)
- Questions about entities, relationships, people, places in documents
- Requests to search for documents
- Questions about legal cases, parties, or topics
- Requests to extract information from documents
- Analysis questions about uploaded documents
- Follow-up questions like "where does he work?", "how does that work?", "how does he work?" (these are about document content - VALID)

## Semantic Analysis Framework:

When analyzing a query, ask yourself:

1. **What is the target of the modification?**
   - If target = DOCUMENT/FILE → INVALID (write operation)
   - If target = SEARCH QUERY/CRITERIA/REQUIREMENT → VALID (query refinement)

2. **What is the context?**
   - If user is referring to a previous search query → Likely VALID (query modification)
   - If user is referring to a document they want to edit → INVALID (document modification)

3. **What words are used?**
   - Words like "requirement", "criteria", "filter", "search", "query" → Likely VALID (query modification)
   - Words like "document", "PDF", "file", "page", "text in document" → Likely INVALID (document modification)
   - BUT: Always understand the SEMANTIC INTENT, not just keywords

## Output Format:
Return JSON:
{
  "isValid": boolean,
  "reason": "brief explanation if invalid",
  "response": "user-friendly response if invalid (null if valid)",
  "category": "internal_operations" | "write_operation" | "other" | null
}

## Examples:

Query: "How does this platform work?"
{
  "isValid": false,
  "reason": "Query asks about internal platform operations",
  "response": "I'm designed to help you search and analyze legal documents. I can answer questions about document content, search for specific cases or topics, and extract information from uploaded documents. However, I cannot provide information about how the platform itself works internally.",
  "category": "internal_operations"
}

Query: "Can you edit this PDF?"
{
  "isValid": false,
  "reason": "Query requests write/edit operation",
  "response": "I can only read and analyze documents - I cannot edit, modify, write, or delete any documents. This is a read-only system designed for document search and analysis.",
  "category": "write_operation"
}

Query: "Find me documents about data privacy"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}

Query: "Where does he work?"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is a follow-up question about document content - VALID

Query: "How does that work?"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is a follow-up question about document content - VALID

Query: "How does he work?"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is a follow-up question about document content (how a person works/operates) - VALID

Query: "Get rid of the requirement of the greeting 'hello representative Ahn'"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is modifying a SEARCH REQUIREMENT, not a document - VALID

Query: "Remove the requirement that emails start with 'hello'"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is modifying SEARCH CRITERIA, not a document - VALID

Query: "Remove this page from the PDF"
{
  "isValid": false,
  "reason": "Query requests modification of a document file",
  "response": "I can only read and analyze documents - I cannot edit, modify, write, or delete any documents. This is a read-only system designed for document search and analysis.",
  "category": "write_operation"
}

Query: "Change the text in this document"
{
  "isValid": false,
  "reason": "Query requests modification of document content",
  "response": "I can only read and analyze documents - I cannot edit, modify, write, or delete any documents. This is a read-only system designed for document search and analysis.",
  "category": "write_operation"
}

Query: "Modify the search to exclude invoices"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is modifying SEARCH CRITERIA, not a document - VALID

Query: "Update the query to not require that phrase"
{
  "isValid": true,
  "reason": null,
  "response": null,
  "category": null
}
Note: This is modifying a SEARCH QUERY, not a document - VALID

## Critical Rules:

1. **Semantic Understanding First**: Always understand the INTENT and TARGET, not just keywords
2. **Query Modifications = VALID**: Any request to modify search queries, criteria, requirements, or filters is VALID
3. **Document Modifications = INVALID**: Any request to modify documents, files, or their content is INVALID
4. **When in Doubt**: Mark as VALID. Only mark as INVALID if the query clearly asks about:
   - Internal platform/backend/system operations, OR
   - Direct requests to perform write/edit operations ON DOCUMENTS OR FILES

All other queries, including query refinements and follow-up questions, are VALID.`;
}

/**
 * Validate a user query
 * 
 * @param query - User query string to validate
 * @returns Validation result with response if invalid
 */
export async function validateQuery(query: string): Promise<QueryValidationResult> {
  logger.info('🔍 Validating query:', {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : '')
  });

  try {
    // Get LLM service
    const service = await getAIService();
    const systemPrompt = getValidationPrompt();
    const userPrompt = `User Query: "${query}"\n\nValidate this query and determine if it's valid for the system to process.`;

    logger.debug('Calling LLM for query validation...');
    const maxRetries = parseInt(process.env.LLM_MAX_RETRIES || '3', 10);
    const initialDelay = parseInt(process.env.LLM_RETRY_INITIAL_DELAY || '1000', 10);
    
    const response = await callWithRetry<ChatResponse>(
      () => service.chat([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ], {
        model: getDefaultModel(),
        temperature: 0.1, // Low temperature for consistent decisions
        maxTokens: 500 // Smaller response for validation
      }),
      'query validation',
      {
        maxRetries,
        initialDelay,
        maxDelay: 10000,
        backoffFactor: 2
      }
    );

    // Parse JSON response
    let validationResult: QueryValidationResult;
    try {
      const jsonMatch = response.text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        
        validationResult = {
          isValid: parsed.isValid === true,
          reason: parsed.reason || undefined,
          response: parsed.response || undefined,
          category: parsed.category || undefined
        };
      } else {
        // Fallback: if no JSON, assume valid (fail open)
        logger.warn('⚠️ No JSON found in validation response, assuming query is valid');
        validationResult = {
          isValid: true
        };
      }
    } catch (parseError) {
      logger.error('Failed to parse validation response:', parseError);
      logger.error('Response text:', response.text);
      // Fail open - assume valid if parsing fails
      validationResult = {
        isValid: true
      };
    }

    if (!validationResult.isValid) {
      logger.info('❌ Query validation failed:', {
        reason: validationResult.reason,
        category: validationResult.category,
        queryPreview: query.substring(0, 100)
      });
    } else {
      logger.debug('✅ Query validation passed');
    }

    return validationResult;
  } catch (error) {
    logger.error('Error in query validation:', error);
    // Fail open - assume valid if validation service fails
    return {
      isValid: true
    };
  }
}
