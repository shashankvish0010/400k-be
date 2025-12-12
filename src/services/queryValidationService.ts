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
  return `You are a query validator for a legal document AI assistant. Determine if a user query is valid for the system to process.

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

### 2. Write/Edit Operations (INVALID)
Direct requests to modify, edit, write, delete, or create documents:
- "Can you edit this PDF?"
- "Can you modify this document?"
- "Can you write to this file?"
- "Can you delete this document?"
- "Can you update this document?"
- "Can you create a new document?"
- Any direct request to perform write/edit operations

## Valid Queries (ALL OTHER QUERIES):
- Questions about document content (including follow-up questions)
- Questions about entities, relationships, people, places in documents
- Requests to search for documents
- Questions about legal cases, parties, or topics
- Requests to extract information from documents
- Analysis questions about uploaded documents
- Follow-up questions like "where does he work?", "how does that work?", "how does he work?" (these are about document content - VALID)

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

## Critical Rule:
When in doubt, mark as VALID. Only mark as INVALID if the query clearly asks about:
1. Internal platform/backend/system operations, OR
2. Direct requests to perform write/edit operations on documents

All other queries, including follow-up questions about document content, are VALID.`;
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
