/**
 * RAG Context Preparation Types
 * 
 * Simplified: Only returns processed text snippets and S3 URLs.
 * Original chunk metadata should be preserved separately and merged when needed.
 */

export interface PreparedTextSnippet {
  text: string;
  originalChunkIndex: number; // Index in the original chunks array
  s3Url?: string; // S3 URL from the original chunk
}

export interface PreparedRagContext {
  textSnippets: PreparedTextSnippet[]; // Array of processed text snippets
  uniqueDocumentUrls: Set<string>; // Set of unique S3 URLs
  /** Phase 3 (Markdown Context Format): structured MD string when ENABLE_MARKDOWN_CONTEXT_FORMAT is ON */
  markdownContext?: string;
  /** Maps sequential chunk index → doc_id for CRAG gatekeeper parsing */
  chunkIndexMap?: Map<number, string>;
  // Optional stats for logging/debugging
  totalTokens?: number;
  originalChunkCount?: number;
  processedChunkCount?: number;
  reductionStats?: {
    originalTokens: number;
    reducedTokens: number;
    reductionPercentage: number;
  };
}

