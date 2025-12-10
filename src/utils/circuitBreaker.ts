/**
 * Circuit Breaker Utility
 * 
 * Tracks failure rates per feature and automatically disables features
 * after threshold failures to prevent cascading failures.
 */

import logger from './logger';

/**
 * Circuit breaker state
 */
type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

/**
 * Feature failure tracking
 */
interface FeatureFailureTracking {
  failures: number;
  successes: number;
  lastFailureTime: number | null;
  state: CircuitState;
  lastStateChange: number;
}

/**
 * Circuit breaker configuration
 */
interface CircuitBreakerConfig {
  failureThreshold: number;      // Number of failures before opening circuit
  successThreshold: number;     // Number of successes in half-open to close
  timeout: number;               // Time in ms before attempting half-open
  resetTimeout: number;          // Time in ms before resetting failure count
}

const DEFAULT_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,           // Open after 3 failures
  successThreshold: 2,           // Close after 2 successes in half-open
  timeout: 60000,                // 1 minute before attempting half-open
  resetTimeout: 300000,          // 5 minutes before resetting failure count
};

/**
 * Feature failure tracking map
 */
const featureTracking = new Map<string, FeatureFailureTracking>();

/**
 * Get or create tracking for a feature
 */
function getTracking(featureName: string): FeatureFailureTracking {
  if (!featureTracking.has(featureName)) {
    featureTracking.set(featureName, {
      failures: 0,
      successes: 0,
      lastFailureTime: null,
      state: 'CLOSED',
      lastStateChange: Date.now(),
    });
  }
  return featureTracking.get(featureName)!;
}

/**
 * Check if feature circuit is open (disabled)
 */
export function isCircuitOpen(featureName: string, config: CircuitBreakerConfig = DEFAULT_CONFIG): boolean {
  const tracking = getTracking(featureName);
  const now = Date.now();

  // Check if we should transition from OPEN to HALF_OPEN
  if (tracking.state === 'OPEN') {
    const timeSinceOpen = now - tracking.lastStateChange;
    if (timeSinceOpen >= config.timeout) {
      tracking.state = 'HALF_OPEN';
      tracking.lastStateChange = now;
      tracking.successes = 0;
      logger.info(`Circuit breaker for ${featureName} transitioning to HALF_OPEN`);
      return false; // Allow attempt in half-open state
    }
    return true; // Still open, block attempts
  }

  // Check if we should reset failure count after timeout
  if (tracking.lastFailureTime && (now - tracking.lastFailureTime) >= config.resetTimeout) {
    tracking.failures = 0;
    tracking.lastFailureTime = null;
    logger.info(`Circuit breaker for ${featureName} resetting failure count`);
  }

  // If we reach here, state is either CLOSED or HALF_OPEN, so circuit is not open
  return false;
}

/**
 * Record a feature success
 */
export function recordSuccess(featureName: string, config: CircuitBreakerConfig = DEFAULT_CONFIG): void {
  const tracking = getTracking(featureName);

  if (tracking.state === 'HALF_OPEN') {
    tracking.successes++;
    if (tracking.successes >= config.successThreshold) {
      tracking.state = 'CLOSED';
      tracking.lastStateChange = Date.now();
      tracking.failures = 0;
      tracking.successes = 0;
      logger.info(`Circuit breaker for ${featureName} closed after successful recovery`);
    }
  } else if (tracking.state === 'CLOSED') {
    // Reset failure count on success in closed state
    if (tracking.failures > 0) {
      tracking.failures = 0;
      tracking.lastFailureTime = null;
    }
  }
}

/**
 * Record a feature failure
 */
export function recordFailure(featureName: string, config: CircuitBreakerConfig = DEFAULT_CONFIG): void {
  const tracking = getTracking(featureName);
  const now = Date.now();

  tracking.failures++;
  tracking.lastFailureTime = now;

  if (tracking.state === 'HALF_OPEN') {
    // Failure in half-open state, immediately open again
    tracking.state = 'OPEN';
    tracking.lastStateChange = now;
    tracking.successes = 0;
    logger.warn(`Circuit breaker for ${featureName} opened after failure in HALF_OPEN state`);
  } else if (tracking.state === 'CLOSED' && tracking.failures >= config.failureThreshold) {
    // Too many failures, open the circuit
    tracking.state = 'OPEN';
    tracking.lastStateChange = now;
    logger.error(`Circuit breaker for ${featureName} opened after ${tracking.failures} failures`);
  }
}

/**
 * Get circuit breaker statistics for a feature
 */
export function getCircuitStats(featureName: string): {
  state: CircuitState;
  failures: number;
  successes: number;
  lastFailureTime: number | null;
} {
  const tracking = getTracking(featureName);
  return {
    state: tracking.state,
    failures: tracking.failures,
    successes: tracking.successes,
    lastFailureTime: tracking.lastFailureTime,
  };
}

/**
 * Reset circuit breaker for a feature (for testing or manual intervention)
 */
export function resetCircuit(featureName: string): void {
  const tracking = getTracking(featureName);
  tracking.failures = 0;
  tracking.successes = 0;
  tracking.lastFailureTime = null;
  tracking.state = 'CLOSED';
  tracking.lastStateChange = Date.now();
  logger.info(`Circuit breaker for ${featureName} manually reset`);
}
