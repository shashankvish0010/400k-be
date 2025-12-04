/**
 * RAG Helper Functions
 * 
 * Shared utilities for building RAG messages and context
 */

import { ChatMessage } from '../aiService';
import { RagContext } from '../aiService';
import { RAG_SYSTEM_PROMPT } from '../../prompts/ragPrompts';
import { QuerySpec } from '../../types/queryTransformation';

/**
 * Build RAG messages with context and conversation history
 * 
 * @param userInput - User's input query
 * @param ctx - RAG context with retrieved documents
 * @param conversationHistory - Previous conversation messages
 * @param querySpec - Optional QuerySpec with retrieval characteristics
 * @returns Array of ChatMessage objects ready for LLM
 */
export function buildRagMessages(
  userInput: string, 
  ctx?: RagContext,
  conversationHistory?: Array<{ type: 'user' | 'assistant'; content: string }>,
  querySpec?: QuerySpec
): ChatMessage[] {
  let system = ctx?.systemPrompt || RAG_SYSTEM_PROMPT;
  
  // Adapt system prompt based on retrieval characteristics
  const characteristics = querySpec?.retrievalCharacteristics;
  if (characteristics) {
    if (characteristics.needsStructuredOutput) {
      system += `

CRITICAL FOR STRUCTURED OUTPUT:
- List ALL items individually, do not summarize or merge
- Format as a clear table or structured list
- Do not drop any rows, even if the list is long
- For "for each X, provide Y" queries, ensure every X is listed`;
    }
    
    if (characteristics.requiresExhaustiveRetrieval) {
      system += `

CRITICAL FOR EXHAUSTIVE RETRIEVAL:
- You have been given ALL matching results (not a sample)
- Ensure your answer includes every relevant item
- Do not say "here are some" - say "here are all"`;
    }
  }
  
  // Use fullContext from hybrid approach if available (includes summaries)
  // Otherwise, build context from retrievedContexts
  let contextBlock = '';
  
  if (ctx?.fullContext) {
    // Use the full context from hybrid approach (already formatted with summaries)
    contextBlock = ctx.fullContext;
  } else if (ctx?.retrievedContexts && ctx.retrievedContexts.length > 0) {
    // Build context from individual retrieved contexts
    contextBlock = ctx.retrievedContexts
      .map((c, i) => {
        // Build enhanced context with document metadata (no internal citation numbers)
        const docInfo = [];
        if (c.original_file_name) docInfo.push(`Document: ${c.original_file_name}`);
        if (c.page_number) docInfo.push(`Page: ${c.page_number}`);
        if (c.section_title) docInfo.push(`Section: ${c.section_title}`);
        // clause_number is in metadata
        if (c.metadata?.clause_number) docInfo.push(`Clause: ${c.metadata.clause_number}`);
        
        const docInfoStr = docInfo.length > 0 ? `${docInfo.join('\n')}\n` : '';
        const s3Info = c.s3_url ? `\n📄 Full Document: ${c.s3_url}` : '';
        
        return `${docInfoStr}${c.text}${s3Info}`;
      })
      .join('\n\n');
  }
    
  const userWithContext = contextBlock
    ? `Context:\n${contextBlock}\n\nUser Question:\n${userInput}`
    : userInput;
  
  // Build messages array with conversation history
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
  ];
  
  // Add conversation history as separate messages if available
  // Limit to last 20 messages (10 user + 10 assistant pairs) to avoid token limits
  if (conversationHistory && conversationHistory.length > 0) {
    const recentHistory = conversationHistory.slice(-20);
    for (const msg of recentHistory) {
      messages.push({
        role: msg.type === 'user' ? 'user' : 'assistant',
        content: msg.content
      });
    }
  }
  
  // Add the current user message with RAG context
  messages.push({ role: 'user', content: userWithContext });
    
  return messages;
}


