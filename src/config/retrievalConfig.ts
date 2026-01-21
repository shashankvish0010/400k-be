/**
 * Retrieval Configuration Constants
 * 
 * Centralized configuration for retrieval, compression, and slave distribution.
 * All magic numbers and thresholds should be defined here.
 */

/**
 * Score thresholds for filtering chunks
 */
export const SCORE_THRESHOLDS = {
  /** Score threshold for exhaustive queries (more lenient) */
  EXHAUSTIVE: 0.1,
  /** Score threshold for normal queries */
  NORMAL: 0.4,
  /** Score threshold for relaxed filtering (no score filtering) */
  RELAXED: 0.0
} as const;

/**
 * Compression thresholds
 */
export const COMPRESSION_THRESHOLDS = {
  /** Compression thresholds for exhaustive queries (very high to prevent compression) */
  EXHAUSTIVE: {
    chunks: 10000,
    tokens: 1000000
  },
  /** Compression thresholds for normal queries */
  NORMAL: {
    chunks: 1000,
    tokens: 200000
  }
} as const;

/**
 * Slave distribution constants
 */
export const SLAVE_DISTRIBUTION = {
  /** Maximum chunks per slave (hard limit) - Increased from 20 to 35 to reduce slave count */
  MAX_CHUNKS_PER_SLAVE: 35,
  /** Minimum chunks per slave to avoid too many slaves */
  MIN_CHUNKS_PER_SLAVE: 5,
  /** Default fallback chunks per slave (used if token counting fails) */
  DEFAULT_CHUNKS_PER_SLAVE: 50,
  /** Token safety margin (use 85% of available tokens) */
  TOKEN_SAFETY_MARGIN: 0.85
} as const;

/**
 * Compression tier thresholds (in tokens)
 * Each tier reduces context size progressively
 */
export const COMPRESSION_TIER_THRESHOLDS = {
  /** Tier 1: Pre-Filtering threshold (500k → 200k tokens) */
  TIER_1: 200000,
  /** Tier 2: Document Compression threshold (200k → 100k tokens) */
  TIER_2: 100000,
  /** Tier 3: Smart Selection threshold (100k → 50k tokens) */
  TIER_3: 50000,
  /** Tier 4: Snippet Extraction threshold (50k → 30k tokens) */
  TIER_4: 30000,
  /** Tier 5: Final Assembly threshold (30k → 25k tokens) */
  TIER_5: 25000
} as const;

/**
 * Document diversity settings for filtering
 */
export const DOCUMENT_DIVERSITY = {
  /** Maximum chunks per document for normal queries */
  MAX_CHUNKS_PER_DOC_NORMAL: 25,
  /** Maximum chunks per document for exhaustive queries */
  MAX_CHUNKS_PER_DOC_EXHAUSTIVE: 50,
  /** Minimum documents required for normal queries */
  MIN_DOCUMENTS_NORMAL: 50,
  /** Minimum documents required for exhaustive queries */
  MIN_DOCUMENTS_EXHAUSTIVE: 10
} as const;

/**
 * Safety limits
 */
export const SAFETY_LIMITS = {
  /** Maximum chunks to return if compression fails (fallback) */
  MAX_FALLBACK_CHUNKS: 500,
  /** Minimum chunks to return if compression fails (fallback) */
  MIN_FALLBACK_CHUNKS: 100,
  /** Threshold for retrying filtering if too many chunks removed (percentage) */
  FILTERING_RETRY_THRESHOLD: 0.5 // 50%
} as const;

/**
 * Reranking limits based on query type
 */
export const RERANKING_LIMITS = {
  EXHAUSTIVE: 500,  // For exhaustive queries (requiresExhaustiveRetrieval = true)
  NORMAL: 50,       // For normal queries
} as const;

/**
 * Structured extraction limits based on query type
 */
export const STRUCTURED_EXTRACTION_LIMITS = {
  EXHAUSTIVE: 2000,  // For exhaustive queries
  NORMAL: 500,       // For normal queries
} as const;

/**
 * Master-Slave cost control limits
 */
export const MASTER_SLAVE_LIMITS = {
  MAX_TOKENS: parseInt(process.env.MASTER_SLAVE_MAX_TOKENS || '500000', 10),
  MAX_LLM_CALLS: parseInt(process.env.MASTER_SLAVE_MAX_LLM_CALLS || '50', 10),
  EARLY_STOP_CONFIDENCE: parseFloat(process.env.MASTER_SLAVE_EARLY_STOP_CONFIDENCE || '0.9'),
} as const;

/**
 * Agentic ACE configuration
 */
export const AGENTIC_ACE_CONFIG = {
  MAX_ITERATIONS: parseInt(process.env.AGENTIC_ACE_MAX_ITERATIONS || '3', 10),
  CONFIDENCE_THRESHOLD: parseFloat(process.env.AGENTIC_ACE_CONFIDENCE_THRESHOLD || '0.9'),
  MIN_RESULTS_THRESHOLD: parseInt(process.env.AGENTIC_ACE_MIN_RESULTS_THRESHOLD || '10', 10),
} as const;

/**
 * Batch processing configuration
 */
export const BATCH_PROCESSING_CONFIG = {
  DEFAULT_BATCH_SIZE: parseInt(process.env.BATCH_PROCESSING_DEFAULT_SIZE || '500', 10),
  MAX_CONCURRENCY: parseInt(process.env.BATCH_PROCESSING_MAX_CONCURRENCY || '3', 10),
  TOKEN_SAFETY_MARGIN: parseFloat(process.env.BATCH_PROCESSING_TOKEN_SAFETY_MARGIN || '0.8'),
} as const;

/**
 * Cache TTL configuration (in seconds)
 */
export const CACHE_TTL = {
  QUERY_ANALYSIS: parseInt(process.env.CACHE_TTL_QUERY_ANALYSIS || '3600', 10),  // 1 hour
  TASK_PLAN: parseInt(process.env.CACHE_TTL_TASK_PLAN || '1800', 10),            // 30 minutes
  EMBEDDINGS: parseInt(process.env.CACHE_TTL_EMBEDDINGS || '86400', 10),         // 24 hours
} as const;

/**
 * Model selection and context window configuration
 * 
 * Gemini 2.5 Flash vs Pro guidance:
 * - Flash (default): Faster, cheaper, good for 80-90% of RAG queries. Use for:
 *   - Simple extraction/summarization
 *   - Most "normal" user questions
 *   - Fast response times
 * - Pro: Deeper reasoning, use for:
 *   - Complex multi-step reasoning
 *   - High-stakes queries (shown to clients/partners)
 *   - When Flash confidence is low or context insufficient
 */
export const MODEL_CONFIG = {
  /** Default model for Gemini (1M context, 65k output) - gemini-3-flash-preview for speed, gemini-2.5-pro for deep reasoning */
  DEFAULT_GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
  /** Default model for Claude (200k context) */
  DEFAULT_CLAUDE_MODEL: process.env.CLAUDE_MODEL || 'claude-sonnet-4-5',
  /** Default model for GPT (400k context) */
  DEFAULT_OPENAI_MODEL: process.env.OPENAI_MODEL || 'gpt-5.1',
  /** Maximum aggregation context tokens (before compression) - 80% of model context window */
  MAX_AGGREGATION_CONTEXT_RATIO: parseFloat(process.env.MAX_AGGREGATION_CONTEXT_RATIO || '0.80'),
  /** Minimum output tokens reserved (10% of context window) */
  MIN_OUTPUT_RESERVE_RATIO: parseFloat(process.env.MIN_OUTPUT_RESERVE_RATIO || '0.10'),
  /** Enable prompt compression for large contexts */
  ENABLE_PROMPT_COMPRESSION: process.env.ENABLE_PROMPT_COMPRESSION !== 'false', // Default: true
  /** Enable cost/latency tracking */
  ENABLE_COST_TRACKING: process.env.ENABLE_COST_TRACKING !== 'false', // Default: true
} as const;

/**
 * Hybrid OpenAI + Gemini Architecture Configuration
 * 
 * Layer 1-2 (OpenAI/Claude based on AI_TYPE): Classification, extraction, entity extraction, translation, query analysis
 * Layer 3 (Gemini - ALWAYS): All final response generation (direct, temporal, structured, master-slave)
 */
export const HYBRID_MODEL_CONFIG = {
  /** Enable hybrid model routing (OpenAI/Claude for Layer 1-2, Gemini for Layer 3) */
  ENABLE_HYBRID_MODE: process.env.ENABLE_HYBRID_MODEL_ROUTING !== 'false', // Default: true
  /** Force OpenAI for structured extraction tasks (Layer 1-2) */
  FORCE_OPENAI_FOR_EXTRACTION: true,
  /** Force Gemini for ALL Layer 3 response generation (direct, temporal, structured, master-slave) */
  FORCE_GEMINI_FOR_RESPONSE_GENERATION: process.env.FORCE_GEMINI_FOR_RESPONSE_GENERATION !== 'false', // Default: true
  /** Force Gemini for master-slave aggregation (Layer 3) - kept for backward compatibility */
  FORCE_GEMINI_FOR_MASTERSLAVE: true,
  /** Disable compression when using Gemini for master-slave (trust 1M context window) */
  DISABLE_COMPRESSION_FOR_GEMINI_MASTERSLAVE: true,
  /** Number of retries for OpenAI Layer 1-2 operations before falling back to Gemini */
  OPENAI_RETRY_COUNT: parseInt(process.env.OPENAI_RETRY_COUNT || '3', 10),
} as const;

