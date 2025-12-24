/**
 * Progress Types
 * 
 * Defines types for chain-of-thoughts progress tracking
 * Supports both legacy (number) and new (structured) progress formats
 */

/**
 * Progress step enum for type safety
 */
export enum ProgressStep {
  ANALYZING = 'analyzing',
  CONTEXT = 'context',
  QUERY_ANALYSIS = 'query-analysis',
  SEARCHING = 'searching',
  RETRIEVED = 'retrieved',
  PROCESSING = 'processing',
  MASTER_SLAVE_INIT = 'master-slave-init',
  ITERATION = 'iteration',
  FINALIZING = 'finalizing',
  SAVING = 'saving',
  COMPLETE = 'complete',
  WEB_SEARCH = 'web-search',
  MEMORY = 'memory',
  RAG_INIT = 'rag-init'
}

/**
 * Lightweight summary of master analysis for progress updates
 * Does not include full analysis object to keep progress updates small
 */
export interface MasterAnalysisSummary {
  confidence: number;
  completeness: boolean;
  gaps?: string[];
  issues?: string[];
  needsMoreData?: boolean;
  reasoning?: string; // Limited to 300 characters - shows first few lines of response
}

/**
 * Progress metadata for additional context
 */
export interface ProgressMetadata {
  documentsRetrieved?: number;
  chunksProcessed?: number;
  totalChunks?: number;
  iteration?: number;
  masterAnalysis?: MasterAnalysisSummary;
}

/**
 * Chain of thoughts progress structure
 * Replaces simple percentage with rich progress information
 */
export interface ChainOfThoughtProgress {
  percentage: number;
  step: ProgressStep | string; // Allow string for backward compatibility
  message: string;
  details?: string;
  metadata?: ProgressMetadata;
}

/**
 * Progress callback type for dependency injection
 * Supports both sync and async implementations
 */
export type ProgressCallback = (progress: ChainOfThoughtProgress) => Promise<void> | void;

/**
 * Type guard to check if progress is structured (new format)
 */
export function isStructuredProgress(progress: number | ChainOfThoughtProgress | undefined): progress is ChainOfThoughtProgress {
  return typeof progress === 'object' && progress !== null && 'percentage' in progress && 'step' in progress && 'message' in progress;
}

/**
 * Type guard to check if progress is number (legacy format)
 */
export function isNumberProgress(progress: number | ChainOfThoughtProgress | undefined): progress is number {
  return typeof progress === 'number';
}

