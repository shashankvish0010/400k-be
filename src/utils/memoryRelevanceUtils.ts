/**
 * Memory Relevance Utilities
 * 
 * Shared utilities for memory relevance checking and validation
 */

import { MemoryContext } from '../types/ragTypes';

/**
 * Check if memory context is valid and has documents
 * 
 * @param memoryContext - The memory context to check
 * @returns true if memory is valid and has documents
 */
export function hasValidMemory(memoryContext: MemoryContext | null): boolean {
  return !!(memoryContext && memoryContext.documents && memoryContext.documents.length > 0);
}

/**
 * Get memory document count
 * 
 * @param memoryContext - The memory context
 * @returns number of documents in memory, or 0 if invalid
 */
export function getMemoryDocumentCount(memoryContext: MemoryContext | null): number {
  if (!hasValidMemory(memoryContext)) {
    return 0;
  }
  return memoryContext!.documents.length;
}

/**
 * Format memory context for logging or prompts
 * 
 * @param memoryContext - The memory context
 * @returns formatted string representation
 */
export function formatMemoryContext(memoryContext: MemoryContext | null): string {
  if (!hasValidMemory(memoryContext)) {
    return '⚠️ CRITICAL: No conversation memory available - this is a NEW query.';
  }

  const docSummaries = memoryContext!.documents.map(doc => 
    `- ${doc.docName} (${doc.docId}): ${doc.summary.substring(0, 200)}`
  ).join('\n');
  
  const recentQueries = memoryContext!.queryHistory
    ?.slice(-5)
    .map(q => `Q: ${q.query}\nA: ${q.response.substring(0, 150)}...`)
    .join('\n\n') || '';

  return `Documents in memory (${memoryContext!.documents.length}):
${docSummaries}

${recentQueries ? `Recent conversation:\n${recentQueries}` : ''}`;
}

