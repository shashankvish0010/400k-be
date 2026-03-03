/**
 * Feature Flags Configuration
 * 
 * Centralized feature flag management for gradual rollout of new features.
 * All flags default to false for safe deployment.
 */

/**
 * Feature flag configuration interface
 */
export interface FeatureFlags {
  ENABLE_COMBINED_QUERY_ANALYSIS: boolean;
  ENABLE_COMBINED_ACE_EXTRACTION: boolean;
  ENABLE_AGGRESSIVE_CACHING: boolean;
  ENABLE_EXHAUSTIVE_RERANKING: boolean;
  ENABLE_BATCH_PROCESSING: boolean;
  ENABLE_CHUNK_CONTEXTUALIZATION: boolean;
  ENABLE_COHERE_RERANKER: boolean;
  ENABLE_VOYAGE_RERANKER: boolean;
  ENABLE_AGENTIC_ACE: boolean;
  // — New RAG pipeline phases —
  /** Phase 1: Group chunks by doc_id, keep only top-N families by cumulative score */
  ENABLE_DOC_FAMILY_GROUPING: boolean;
  /** Phase 2: For reranked chunks, fetch surrounding sibling chunks from OpenSearch */
  ENABLE_SMALL_TO_BIG_RETRIEVAL: boolean;
  /** Phase 3: Format context as structured Markdown (###/####) instead of plain text */
  ENABLE_MARKDOWN_CONTEXT_FORMAT: boolean;
  /** Phase 4: Single MiniMax CRAG gatekeeper call instead of 5-25 parallel slaves */
  ENABLE_CRAG_GATEKEEPER: boolean;
  /** Phase 6: Merge all chunks in a DocFamily into a single "Document Representative" */
  ENABLE_DOC_RECONSTRUCTION: boolean;
}

/**
 * Get feature flag value from environment variable
 * Defaults to false for safe rollout
 */
function getFeatureFlag(envVar: string, defaultValue: boolean = false): boolean {
  const value = process.env[envVar];
  if (value === undefined) {
    return defaultValue;
  }
  return value.toLowerCase() === 'true' || value === '1';
}

/**
 * Feature flags configuration
 * All flags default to false for safe deployment
 */
export const FEATURE_FLAGS: FeatureFlags = {
  ENABLE_COMBINED_QUERY_ANALYSIS: getFeatureFlag('ENABLE_COMBINED_QUERY_ANALYSIS', false),
  ENABLE_COMBINED_ACE_EXTRACTION: getFeatureFlag('ENABLE_COMBINED_ACE_EXTRACTION', false),
  ENABLE_AGGRESSIVE_CACHING: getFeatureFlag('ENABLE_AGGRESSIVE_CACHING', false),
  ENABLE_EXHAUSTIVE_RERANKING: getFeatureFlag('ENABLE_EXHAUSTIVE_RERANKING', false),
  ENABLE_BATCH_PROCESSING: getFeatureFlag('ENABLE_BATCH_PROCESSING', false),
  ENABLE_CHUNK_CONTEXTUALIZATION: getFeatureFlag('ENABLE_CHUNK_CONTEXTUALIZATION', false),
  ENABLE_COHERE_RERANKER: getFeatureFlag('ENABLE_COHERE_RERANKER', false),
  ENABLE_VOYAGE_RERANKER: getFeatureFlag('ENABLE_VOYAGE_RERANKER', false),
  ENABLE_AGENTIC_ACE: getFeatureFlag('ENABLE_AGENTIC_ACE', false),
  // New RAG pipeline phases
  ENABLE_DOC_FAMILY_GROUPING: getFeatureFlag('ENABLE_DOC_FAMILY_GROUPING', true),      // default ON
  ENABLE_SMALL_TO_BIG_RETRIEVAL: getFeatureFlag('ENABLE_SMALL_TO_BIG_RETRIEVAL', false), // default OFF (opt-in)
  ENABLE_MARKDOWN_CONTEXT_FORMAT: getFeatureFlag('ENABLE_MARKDOWN_CONTEXT_FORMAT', true), // default ON
  ENABLE_CRAG_GATEKEEPER: getFeatureFlag('ENABLE_CRAG_GATEKEEPER', true),               // default ON
  ENABLE_DOC_RECONSTRUCTION: getFeatureFlag('ENABLE_DOC_RECONSTRUCTION', true),       // default ON
};

/**
 * Check if a feature is enabled
 */
export function isFeatureEnabled(flag: keyof FeatureFlags): boolean {
  return FEATURE_FLAGS[flag];
}
