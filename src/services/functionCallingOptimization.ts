/**
 * Function Calling Optimization Service
 * 
 * Uses AI function/tool calling to fetch context from Redis/DB on-demand
 * Reduces context window by not loading all data upfront
 */

import logger from '../utils/logger';
import { ChatMessage, ChatRequestOptions } from './aiService';
import { SearchResult } from './searchService';

/**
 * Function definitions for on-demand context retrieval
 */
export const contextRetrievalFunctions = [
  {
    type: 'function' as const,
    function: {
      name: 'get_document_context',
      description: 'Retrieve specific document context by document ID. Use this when you need detailed information from a specific document that was mentioned in the search results but not fully included in the context.',
      parameters: {
        type: 'object',
        properties: {
          docId: {
            type: 'string',
            description: 'The document ID to retrieve context for'
          },
          chunkIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional: Specific chunk IDs to retrieve. If not provided, retrieves all chunks for the document.'
          }
        },
        required: ['docId']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_memory_context',
      description: 'Retrieve conversation memory context for the current session. Use this when you need to reference previous conversations or stored document summaries.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'The session ID to retrieve memory for'
          },
          query: {
            type: 'string',
            description: 'Optional: Query to filter relevant memory'
          }
        },
        required: ['sessionId']
      }
    }
  }
];

/**
 * Handler for get_document_context function
 */
export async function handleGetDocumentContext(
  docId: string,
  chunkIds?: string[]
): Promise<string> {
  try {
    const { searchChunksHybrid } = await import('./searchService');
    const aiService = (await import('./aiService')).default;
    
    // Create a dummy query to search for the document
    const queryVector = await aiService.embed('retrieve document');
    const vector = Array.isArray(queryVector) ? queryVector[0].vector : queryVector.vector;
    
    const results = await searchChunksHybrid(
      vector,
      '',
      {
        size: chunkIds?.length || 50,
        docId,
        minScore: 0.1 // Low threshold to get all chunks
      }
    );
    
    // Filter by chunkIds if provided
    const filteredResults = chunkIds && chunkIds.length > 0
      ? results.filter(r => chunkIds.includes(r.chunk_id || ''))
      : results;
    
    if (filteredResults.length === 0) {
      return `No context found for document ${docId}`;
    }
    
    // Format results
    return filteredResults.map((chunk, idx) => 
      `[Document: ${chunk.original_file_name || chunk.doc_id}, Page ${chunk.page_number || 'N/A'}, Chunk ${idx + 1}]\n${chunk.text || ''}`
    ).join('\n\n---\n\n');
  } catch (error) {
    logger.error('❌ Failed to get document context:', error);
    return `Error retrieving document context: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Handler for get_memory_context function
 */
export async function handleGetMemoryContext(
  sessionId: string,
  query?: string
): Promise<string> {
  try {
    const { getRelevantMemory } = await import('./memoryService');
    const memory = await getRelevantMemory(sessionId, query || '');
    
    if (!memory || !memory.documents || memory.documents.length === 0) {
      return 'No memory context available for this session';
    }
    
    // Format memory context
    const docSummaries = memory.documents.map(doc => 
      `Document: ${doc.docName} (${doc.docId})\nSummary: ${doc.summary}\nKey Facts: ${doc.keyFacts.join(', ')}`
    ).join('\n\n---\n\n');
    
    const history = memory.queryHistory && memory.queryHistory.length > 0
      ? '\n\nRecent History:\n' + memory.queryHistory.slice(-5).map(q => 
          `Q: ${q.query}\nA: ${q.response.substring(0, 200)}...`
        ).join('\n\n---\n\n')
      : '';
    
    return `Memory Context:\n${docSummaries}${history}`;
  } catch (error) {
    logger.error('❌ Failed to get memory context:', error);
    return `Error retrieving memory context: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Process function calls from AI response
 */
export async function processFunctionCalls(
  toolCalls: any[],
  sessionId?: string
): Promise<Array<{ role: 'function'; name: string; content: string }>> {
  const functionResults: Array<{ role: 'function'; name: string; content: string }> = [];
  
  for (const toolCall of toolCalls) {
    const functionName = toolCall.function?.name;
    const functionArgs = JSON.parse(toolCall.function?.arguments || '{}');
    
    logger.info('🔧 Processing function call:', { functionName, functionArgs });
    
    try {
      let result: string;
      
      if (functionName === 'get_document_context') {
        result = await handleGetDocumentContext(
          functionArgs.docId,
          functionArgs.chunkIds
        );
      } else if (functionName === 'get_memory_context') {
        result = await handleGetMemoryContext(
          functionArgs.sessionId || sessionId || '',
          functionArgs.query
        );
      } else {
        result = `Unknown function: ${functionName}`;
      }
      
      functionResults.push({
        role: 'function',
        name: functionName,
        content: result
      });
    } catch (error) {
      logger.error('❌ Function call failed:', { functionName, error });
      functionResults.push({
        role: 'function',
        name: functionName,
        content: `Error: ${error instanceof Error ? error.message : String(error)}`
      });
    }
  }
  
  return functionResults;
}

/**
 * Enhanced chat with function calling support for context optimization
 * Uses function calling to fetch context on-demand instead of loading everything upfront
 */
export async function chatWithFunctionCallingOptimization(
  messages: ChatMessage[],
  options?: ChatRequestOptions & { sessionId?: string; enableFunctionCalling?: boolean },
  availableChunks?: SearchResult[]
): Promise<{ text: string; model: string; usage?: any }> {
  const aiService = (await import('./aiService')).default;
  const enableFunctionCalling = options?.enableFunctionCalling !== false; // Default to true
  
  if (!enableFunctionCalling || !availableChunks || availableChunks.length === 0) {
    // Fallback to regular chat
    return await aiService.chat(messages, options);
  }
  
  // Include minimal context (just document IDs and summaries)
  const minimalContext = availableChunks.slice(0, 5).map(chunk => ({
    docId: chunk.doc_id,
    docName: chunk.original_file_name,
    summary: chunk.text?.substring(0, 200) || ''
  }));
  
  const enhancedMessages: ChatMessage[] = [
    ...messages,
    {
      role: 'system',
      content: `You have access to ${availableChunks.length} document chunks. 
      Use the get_document_context function to retrieve detailed information when needed.
      Available documents: ${minimalContext.map(d => `${d.docName} (${d.docId})`).join(', ')}`
    }
  ];
  
  // Add function calling support
  const requestOptions: any = {
    ...options,
    tools: contextRetrievalFunctions,
    tool_choice: 'auto'
  };
  
  // Make initial call
  const response = await aiService.chat(enhancedMessages, requestOptions);
  
  // Check for function calls
  const rawResponse = response.raw as any;
  const toolCalls = rawResponse?.choices?.[0]?.message?.tool_calls;
  
  if (toolCalls && toolCalls.length > 0) {
    logger.info('🔧 Function calls detected, processing...', { count: toolCalls.length });
    
    // Process function calls
    const functionResults = await processFunctionCalls(toolCalls, options?.sessionId);
    
    // Add function results to messages and call again
    const messagesWithFunctions: ChatMessage[] = [
      ...enhancedMessages,
      {
        role: 'assistant',
        content: '',
        tool_calls: toolCalls
      } as any,
      ...functionResults.map(fr => ({
        role: 'function' as const,
        name: fr.name,
        content: fr.content
      }))
    ];
    
    // Get final response
    const finalResponse = await aiService.chat(messagesWithFunctions, options);
    return {
      text: finalResponse.text,
      model: finalResponse.model || response.model,
      usage: finalResponse.usage
    };
  }
  
  return {
    text: response.text,
    model: response.model || '',
    usage: response.usage
  };
}

