/**
 * Monitoring Service
 * 
 * Tracks RAG metrics, performance, and error rates
 */

import logger from '../utils/logger';

/**
 * Error metrics interface
 */
export interface ErrorMetrics {
  operation: string;              // Operation name (e.g., 'memory_operation', 'llm_api', 'opensearch')
  errorType: 'retryable' | 'non-retryable';
  errorMessage: string;
  retryCount?: number;            // Number of retries attempted
  timestamp: Date;
  context?: Record<string, any>;   // Additional context
}

/**
 * In-memory error metrics storage (can be replaced with database or monitoring service)
 */
const errorMetrics: ErrorMetrics[] = [];
const MAX_ERROR_METRICS = 1000; // Keep last 1000 errors

/**
 * Retry success/failure tracking
 */
interface RetryStats {
  operation: string;
  totalAttempts: number;
  successfulRetries: number;
  failedAfterRetries: number;
  averageRetries: number;
}

const retryStats = new Map<string, RetryStats>();

/**
 * RAG metrics interface
 */
export interface RAGMetrics {
  queryLatency: number;          // Total query processing time (ms)
  retrievalLatency: number;       // Document retrieval time (ms)
  rerankingLatency?: number;      // Reranking time (ms)
  generationLatency: number;      // LLM generation time (ms)
  totalLatency: number;           // End-to-end latency (ms)
  tokensUsed?: number;            // Total tokens used
  costEstimate?: number;          // Estimated cost in USD
  retrievalQuality?: number;      // Average retrieval score (0-1)
  cacheHitRate?: number;          // Cache hit rate (0-1)
  strategy?: string;              // Retrieval strategy used
  taskType?: string;              // Task type
  complexity?: string;            // Task complexity
}

/**
 * Track RAG metrics
 */
export async function trackRAGMetrics(metrics: RAGMetrics): Promise<void> {
  try {
    // Log metrics
    logger.info('📊 RAG Metrics:', {
      queryLatency: `${metrics.queryLatency}ms`,
      retrievalLatency: `${metrics.retrievalLatency}ms`,
      rerankingLatency: metrics.rerankingLatency ? `${metrics.rerankingLatency}ms` : 'N/A',
      generationLatency: `${metrics.generationLatency}ms`,
      totalLatency: `${metrics.totalLatency}ms`,
      tokensUsed: metrics.tokensUsed || 'N/A',
      costEstimate: metrics.costEstimate ? `$${metrics.costEstimate.toFixed(4)}` : 'N/A',
      retrievalQuality: metrics.retrievalQuality?.toFixed(2) || 'N/A',
      cacheHitRate: metrics.cacheHitRate ? `${(metrics.cacheHitRate * 100).toFixed(1)}%` : 'N/A',
      strategy: metrics.strategy || 'N/A',
      taskType: metrics.taskType || 'N/A',
      complexity: metrics.complexity || 'N/A'
    });

    // TODO: Send to monitoring service (e.g., Datadog, CloudWatch, etc.)
    // await sendToMonitoringService(metrics);
  } catch (error) {
    logger.error('Failed to track RAG metrics:', error);
  }
}

/**
 * Log query performance
 */
export function logQueryPerformance(query: string, metrics: RAGMetrics): void {
  const performanceSummary = {
    query: query.substring(0, 100) + (query.length > 100 ? '...' : ''),
    totalLatency: `${metrics.totalLatency}ms`,
    breakdown: {
      retrieval: `${metrics.retrievalLatency}ms (${((metrics.retrievalLatency / metrics.totalLatency) * 100).toFixed(1)}%)`,
      generation: `${metrics.generationLatency}ms (${((metrics.generationLatency / metrics.totalLatency) * 100).toFixed(1)}%)`,
      ...(metrics.rerankingLatency && {
        reranking: `${metrics.rerankingLatency}ms (${((metrics.rerankingLatency / metrics.totalLatency) * 100).toFixed(1)}%)`
      })
    },
    tokens: metrics.tokensUsed || 'N/A',
    cost: metrics.costEstimate ? `$${metrics.costEstimate.toFixed(4)}` : 'N/A',
    quality: metrics.retrievalQuality?.toFixed(2) || 'N/A'
  };

  logger.info('📈 Query Performance:', performanceSummary);
}

/**
 * Calculate cost estimate based on tokens and model
 */
export function calculateCostEstimate(tokens: number, model: string): number {
  // Pricing per 1K tokens (as of 2024, update as needed)
  const pricing: Record<string, { input: number; output: number }> = {
    'gpt-5.1': { input: 0.0025, output: 0.01 },
    'gpt-5-latest': { input: 0.0025, output: 0.01 },
    'gpt-4o': { input: 0.0025, output: 0.01 },
    'gpt-4o-mini': { input: 0.00015, output: 0.0006 },
    'gpt-4-turbo': { input: 0.01, output: 0.03 },
    'gpt-3.5-turbo': { input: 0.0005, output: 0.0015 },
    'claude-3-opus': { input: 0.015, output: 0.075 },
    'claude-3-sonnet': { input: 0.003, output: 0.015 },
    'claude-3-haiku': { input: 0.00025, output: 0.00125 },
    'claude-3-5-sonnet': { input: 0.003, output: 0.015 }
  };

  // Default to gpt-5.1 pricing if model not found
  const modelPricing = pricing[model] || pricing['gpt-5.1'];
  
  // Estimate: 80% input, 20% output (typical ratio)
  const inputTokens = tokens * 0.8;
  const outputTokens = tokens * 0.2;
  
  const inputCost = (inputTokens / 1000) * modelPricing.input;
  const outputCost = (outputTokens / 1000) * modelPricing.output;
  
  return inputCost + outputCost;
}

/**
 * Calculate average retrieval quality from search results
 */
export function calculateRetrievalQuality(scores: number[]): number {
  if (scores.length === 0) {
    return 0;
  }
  
  const sum = scores.reduce((a, b) => a + b, 0);
  return sum / scores.length;
}

/**
 * Track error occurrence
 */
export function trackError(metrics: ErrorMetrics): void {
  try {
    // Add to error metrics array
    errorMetrics.push(metrics);
    
    // Keep only last N errors
    if (errorMetrics.length > MAX_ERROR_METRICS) {
      errorMetrics.shift();
    }
    
    // Log error
    logger.error(`❌ Error tracked: ${metrics.operation}`, {
      errorType: metrics.errorType,
      errorMessage: metrics.errorMessage,
      retryCount: metrics.retryCount,
      context: metrics.context
    });
    
    // TODO: Send to monitoring service (e.g., Datadog, CloudWatch, etc.)
    // await sendErrorToMonitoringService(metrics);
  } catch (error) {
    logger.error('Failed to track error:', error);
  }
}

/**
 * Track retry attempt
 */
export function trackRetryAttempt(
  operation: string,
  attemptNumber: number,
  success: boolean
): void {
  try {
    if (!retryStats.has(operation)) {
      retryStats.set(operation, {
        operation,
        totalAttempts: 0,
        successfulRetries: 0,
        failedAfterRetries: 0,
        averageRetries: 0
      });
    }
    
    const stats = retryStats.get(operation)!;
    stats.totalAttempts += 1;
    
    if (success && attemptNumber > 0) {
      stats.successfulRetries += 1;
    } else if (!success && attemptNumber > 0) {
      stats.failedAfterRetries += 1;
    }
    
    // Update average retries (simple moving average)
    const totalRetries = stats.successfulRetries + stats.failedAfterRetries;
    if (totalRetries > 0) {
      stats.averageRetries = (stats.averageRetries * (totalRetries - 1) + attemptNumber) / totalRetries;
    }
    
    logger.debug(`🔄 Retry tracked: ${operation}`, {
      attempt: attemptNumber,
      success,
      stats: {
        totalAttempts: stats.totalAttempts,
        successfulRetries: stats.successfulRetries,
        failedAfterRetries: stats.failedAfterRetries,
        averageRetries: stats.averageRetries.toFixed(2)
      }
    });
  } catch (error) {
    logger.error('Failed to track retry attempt:', error);
  }
}

/**
 * Get error rate for an operation
 */
export function getErrorRate(operation: string, timeWindowMinutes: number = 60): {
  errorCount: number;
  totalOperations: number;
  errorRate: number;
  retryableErrors: number;
  nonRetryableErrors: number;
} {
  const cutoffTime = new Date(Date.now() - timeWindowMinutes * 60 * 1000);
  const recentErrors = errorMetrics.filter(
    e => e.operation === operation && e.timestamp >= cutoffTime
  );
  
  const stats = retryStats.get(operation);
  const totalOperations = stats?.totalAttempts || 0;
  const errorCount = recentErrors.length;
  const retryableErrors = recentErrors.filter(e => e.errorType === 'retryable').length;
  const nonRetryableErrors = recentErrors.filter(e => e.errorType === 'non-retryable').length;
  
  return {
    errorCount,
    totalOperations,
    errorRate: totalOperations > 0 ? errorCount / totalOperations : 0,
    retryableErrors,
    nonRetryableErrors
  };
}

/**
 * Get all error metrics summary
 */
export function getErrorMetricsSummary(): {
  totalErrors: number;
  errorsByOperation: Record<string, number>;
  errorsByType: Record<string, number>;
  retryStats: Array<RetryStats>;
} {
  const errorsByOperation: Record<string, number> = {};
  const errorsByType: Record<string, number> = {};
  
  for (const error of errorMetrics) {
    errorsByOperation[error.operation] = (errorsByOperation[error.operation] || 0) + 1;
    errorsByType[error.errorType] = (errorsByType[error.errorType] || 0) + 1;
  }
  
  return {
    totalErrors: errorMetrics.length,
    errorsByOperation,
    errorsByType,
    retryStats: Array.from(retryStats.values())
  };
}

/**
 * Clear error metrics (for testing or reset)
 */
export function clearErrorMetrics(): void {
  errorMetrics.length = 0;
  retryStats.clear();
  logger.info('🧹 Error metrics cleared');
}

