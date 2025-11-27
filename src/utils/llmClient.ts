/**
 * LLM Client Utilities
 * 
 * Provides retry logic and circuit breaker patterns for LLM calls
 */

import logger from './logger';
import { trackError, trackRetryAttempt } from '../services/monitoringService';

/**
 * Error types for classification
 */
type ErrorType = 'retryable' | 'non-retryable';

/**
 * Retry configuration
 */
interface RetryConfig {
  maxRetries?: number;
  initialDelay?: number;
  maxDelay?: number;
  backoffFactor?: number;
}

const DEFAULT_RETRY_CONFIG: Required<RetryConfig> = {
  maxRetries: 3,
  initialDelay: 1000,
  maxDelay: 10000,
  backoffFactor: 2
};

/**
 * Call operation with retry logic
 */
export async function callWithRetry<T>(
  operation: () => Promise<T>,
  context: string,
  config: RetryConfig = {}
): Promise<T> {
  const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...config };
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
    try {
      const result = await operation();
      
      // Track successful retry if this was a retry attempt
      if (attempt > 0) {
        trackRetryAttempt(context, attempt, true);
      }
      
      return result;
    } catch (error) {
      lastError = error as Error;
      const errorClassification = classifyError(error as Error);
      const errorType: 'retryable' | 'non-retryable' = errorClassification === 'retryable' ? 'retryable' : 'non-retryable';
      
      // Track error
      trackError({
        operation: context,
        errorType,
        errorMessage: (error as Error).message || String(error),
        retryCount: attempt,
        timestamp: new Date(),
        context: {
          attempt,
          maxRetries: retryConfig.maxRetries
        }
      });
      
      // Check if error is retryable
      if (!shouldRetry(error as Error, attempt, retryConfig.maxRetries)) {
        logger.warn(`❌ Non-retryable error in ${context}:`, error);
        
        // Track failed retry
        if (attempt > 0) {
          trackRetryAttempt(context, attempt, false);
        }
        
        throw error;
      }

      // If not last attempt, wait and retry
      if (attempt < retryConfig.maxRetries) {
        const delay = calculateBackoffDelay(attempt, retryConfig.initialDelay, retryConfig.maxDelay, retryConfig.backoffFactor);
        logger.warn(`⚠️ Retry ${attempt + 1}/${retryConfig.maxRetries} for ${context} after ${delay}ms:`, (error as Error).message);
        await new Promise(resolve => setTimeout(resolve, delay));
      } else {
        // All retries exhausted
        trackRetryAttempt(context, attempt, false);
      }
    }
  }

  // All retries exhausted
  logger.error(`❌ All retries exhausted for ${context}`);
  throw lastError || new Error(`Operation failed after ${retryConfig.maxRetries} retries`);
}

/**
 * Classify error as retryable or non-retryable
 */
export function classifyError(error: Error): ErrorType {
  const errorMessage = error.message.toLowerCase();
  const errorName = error.name.toLowerCase();

  // Non-retryable errors
  const nonRetryablePatterns = [
    'authentication',
    'authorization',
    'forbidden',
    'invalid',
    'malformed',
    'syntax error',
    'validation',
    'bad request',
    '400',
    '401',
    '403'
  ];

  for (const pattern of nonRetryablePatterns) {
    if (errorMessage.includes(pattern) || errorName.includes(pattern)) {
      return 'non-retryable';
    }
  }

  // Retryable errors
  const retryablePatterns = [
    'timeout',
    'network',
    'connection',
    'econnreset',
    'etimedout',
    'rate limit',
    '429',
    '500',
    '502',
    '503',
    '504',
    'service unavailable',
    'temporary'
  ];

  for (const pattern of retryablePatterns) {
    if (errorMessage.includes(pattern) || errorName.includes(pattern)) {
      return 'retryable';
    }
  }

  // Default: retryable (conservative approach)
  return 'retryable';
}

/**
 * Calculate backoff delay with exponential backoff
 */
export function calculateBackoffDelay(
  attempt: number,
  baseDelay: number,
  maxDelay: number,
  backoffFactor: number = 2
): number {
  const delay = baseDelay * Math.pow(backoffFactor, attempt);
  return Math.min(delay, maxDelay);
}

/**
 * Check if operation should be retried
 */
export function shouldRetry(
  error: Error,
  attempt: number,
  maxRetries: number
): boolean {
  if (attempt >= maxRetries) {
    return false;
  }

  const errorType = classifyError(error);
  return errorType === 'retryable';
}

/**
 * Simple circuit breaker implementation
 */
class CircuitBreaker {
  private failures: number = 0;
  private lastFailureTime: number = 0;
  private state: 'closed' | 'open' | 'half-open' = 'closed';

  constructor(
    private failureThreshold: number = 5,
    private resetTimeout: number = 60000 // 60 seconds
  ) {}

  async execute<T>(operation: () => Promise<T>, context: string): Promise<T> {
    // Check circuit state
    if (this.state === 'open') {
      if (Date.now() - this.lastFailureTime > this.resetTimeout) {
        this.state = 'half-open';
        logger.info(`🔄 Circuit breaker half-open for ${context}`);
      } else {
        throw new Error(`Circuit breaker is open for ${context}`);
      }
    }

    try {
      const result = await operation();
      
      // Success: reset failures if in half-open, close circuit
      if (this.state === 'half-open') {
        this.state = 'closed';
        this.failures = 0;
        logger.info(`✅ Circuit breaker closed for ${context}`);
      } else if (this.state === 'closed') {
        this.failures = 0;
      }

      return result;
    } catch (error) {
      this.failures++;
      this.lastFailureTime = Date.now();

      // Open circuit if threshold exceeded
      if (this.failures >= this.failureThreshold) {
        this.state = 'open';
        logger.error(`🔴 Circuit breaker opened for ${context} after ${this.failures} failures`);
      }

      throw error;
    }
  }

  getState(): string {
    return this.state;
  }

  reset(): void {
    this.state = 'closed';
    this.failures = 0;
    this.lastFailureTime = 0;
  }
}

// Global circuit breakers per context
const circuitBreakers = new Map<string, CircuitBreaker>();

/**
 * Call operation with circuit breaker
 */
export async function callWithCircuitBreaker<T>(
  operation: () => Promise<T>,
  context: string,
  failureThreshold: number = 5,
  resetTimeout: number = 60000
): Promise<T> {
  // Get or create circuit breaker for this context
  if (!circuitBreakers.has(context)) {
    circuitBreakers.set(context, new CircuitBreaker(failureThreshold, resetTimeout));
  }

  const breaker = circuitBreakers.get(context)!;
  return breaker.execute(operation, context);
}

/**
 * Reset circuit breaker for a context
 */
export function resetCircuitBreaker(context: string): void {
  const breaker = circuitBreakers.get(context);
  if (breaker) {
    breaker.reset();
    logger.info(`🔄 Circuit breaker reset for ${context}`);
  }
}

/**
 * Get circuit breaker state
 */
export function getCircuitBreakerState(context: string): string {
  const breaker = circuitBreakers.get(context);
  return breaker ? breaker.getState() : 'closed';
}

