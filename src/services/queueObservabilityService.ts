/**
 * Queue Observability Service
 * 
 * Provides metrics, alerts, and monitoring for queue health
 */

import logger from '../utils/logger';
import { getQueueMetrics, getQueueHealth } from './queueService';

export interface QueueAlert {
  level: 'info' | 'warn' | 'error';
  message: string;
  timestamp: Date;
  metric?: string;
  value?: number;
  threshold?: number;
}

let alertCallbacks: Array<(alert: QueueAlert) => void> = [];

/**
 * Register an alert callback
 * Callbacks will be invoked when alerts are triggered
 */
export function registerAlertCallback(callback: (alert: QueueAlert) => void): void {
  alertCallbacks.push(callback);
}

/**
 * Remove an alert callback
 */
export function unregisterAlertCallback(callback: (alert: QueueAlert) => void): void {
  alertCallbacks = alertCallbacks.filter(cb => cb !== callback);
}

/**
 * Emit an alert to all registered callbacks
 */
function emitAlert(alert: QueueAlert): void {
  logger[alert.level](`Queue Alert [${alert.level.toUpperCase()}]:`, {
    message: alert.message,
    metric: alert.metric,
    value: alert.value,
    threshold: alert.threshold
  });
  
  alertCallbacks.forEach(callback => {
    try {
      callback(alert);
    } catch (error) {
      logger.error('Alert callback error:', error);
    }
  });
}

/**
 * Check queue metrics and emit alerts if thresholds are exceeded
 * Includes timeout handling to prevent hanging on Redis timeouts
 */
export async function checkQueueAlerts(): Promise<QueueAlert[]> {
  const alerts: QueueAlert[] = [];
  
  try {
    // Add timeout wrapper to prevent hanging on Redis timeouts
    const METRICS_TIMEOUT_MS = 30000; // 30 seconds timeout for metrics check
    
    let metrics: Awaited<ReturnType<typeof getQueueMetrics>>;
    let health: Awaited<ReturnType<typeof getQueueHealth>>;
    
    try {
      const metricsPromise = getQueueMetrics();
      const healthPromise = getQueueHealth();
      
      // Race against timeout
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Queue metrics check timeout')), METRICS_TIMEOUT_MS);
      });
      
      [metrics, health] = await Promise.race([
        Promise.all([metricsPromise, healthPromise]),
        timeoutPromise
      ]);
    } catch (error: any) {
      // If timeout or error, log and return empty metrics
      if (error?.message?.includes('timeout') || error?.message?.includes('Command timed out')) {
        logger.warn('⚠️ Queue metrics check timed out, skipping alerts this cycle', {
          error: error.message
        });
        // Return empty metrics to prevent alerts from firing
        metrics = {
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0
        };
        health = {
          healthy: false,
          queues: {
            standard: { connected: false, hasWorkers: false },
            priority: { connected: false, hasWorkers: false }
          },
          metrics: {
            waiting: 0,
            active: 0,
            delayed: 0,
            stalled: 0,
            failed: 0
          },
          issues: ['Metrics check timed out']
        };
      } else {
        throw error;
      }
    }
    
    // Alert: High number of waiting jobs
    if (metrics.waiting > 50) {
      const alert: QueueAlert = {
        level: metrics.waiting > 100 ? 'error' : 'warn',
        message: `High number of waiting jobs: ${metrics.waiting}`,
        timestamp: new Date(),
        metric: 'waiting',
        value: metrics.waiting,
        threshold: 50
      };
      alerts.push(alert);
      emitAlert(alert);
    }
    
    // Alert: Stalled jobs detected
    if (metrics.stalled && metrics.stalled > 0) {
      const alert: QueueAlert = {
        level: metrics.stalled > 5 ? 'error' : 'warn',
        message: `${metrics.stalled} job(s) are stalled`,
        timestamp: new Date(),
        metric: 'stalled',
        value: metrics.stalled,
        threshold: 0
      };
      alerts.push(alert);
      emitAlert(alert);
    }
    
    // Alert: High number of failed jobs
    if (metrics.failed > 100) {
      const alert: QueueAlert = {
        level: metrics.failed > 500 ? 'error' : 'warn',
        message: `High number of failed jobs: ${metrics.failed}`,
        timestamp: new Date(),
        metric: 'failed',
        value: metrics.failed,
        threshold: 100
      };
      alerts.push(alert);
      emitAlert(alert);
    }
    
    // Alert: Workers not processing
    if (!health.queues.standard.hasWorkers && !health.queues.priority.hasWorkers) {
      const alert: QueueAlert = {
        level: 'error',
        message: 'No workers detected - jobs may not be processed',
        timestamp: new Date(),
        metric: 'hasWorkers',
        value: 0
      };
      alerts.push(alert);
      emitAlert(alert);
    }
    
    // Alert: Queue health issues
    if (health.issues.length > 0) {
      health.issues.forEach(issue => {
        const alert: QueueAlert = {
          level: 'warn',
          message: issue,
          timestamp: new Date()
        };
        alerts.push(alert);
        emitAlert(alert);
      });
    }
    
    // Alert: Last processed time too old
    if (health.lastProcessed) {
      const timeSinceLastProcessed = Date.now() - health.lastProcessed.getTime();
      const IDLE_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes
      
      if (timeSinceLastProcessed > IDLE_THRESHOLD_MS && metrics.waiting > 0) {
        const alert: QueueAlert = {
          level: 'error',
          message: `Workers appear idle - last job processed ${Math.round(timeSinceLastProcessed / 1000 / 60)} minutes ago`,
          timestamp: new Date(),
          metric: 'lastProcessed',
          value: timeSinceLastProcessed,
          threshold: IDLE_THRESHOLD_MS
        };
        alerts.push(alert);
        emitAlert(alert);
      }
    }
    
  } catch (error: any) {
    logger.error('Failed to check queue alerts:', error);
    const alert: QueueAlert = {
      level: 'error',
      message: `Failed to check queue alerts: ${error.message}`,
      timestamp: new Date()
    };
    alerts.push(alert);
    emitAlert(alert);
  }
  
  return alerts;
}

/**
 * Get comprehensive observability metrics
 */
export async function getObservabilityMetrics(): Promise<{
  metrics: {
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
    stalled?: number;
  };
  health: {
    healthy: boolean;
    queues: {
      standard: { connected: boolean; hasWorkers: boolean };
      priority: { connected: boolean; hasWorkers: boolean };
    };
    lastProcessed?: Date;
    issues: string[];
  };
  alerts: QueueAlert[];
  timestamp: Date;
}> {
  const metrics = await getQueueMetrics();
  const health = await getQueueHealth();
  const alerts = await checkQueueAlerts();
  
  return {
    metrics,
    health,
    alerts,
    timestamp: new Date()
  };
}

/**
 * Start periodic alert checking
 * Checks every 5 minutes by default
 */
let alertInterval: NodeJS.Timeout | null = null;

export function startAlertMonitoring(intervalMs: number = 5 * 60 * 1000): void {
  if (alertInterval) {
    logger.warn('Alert monitoring already started');
    return;
  }
  
  logger.info('Starting queue alert monitoring', {
    intervalMs
  });
  
  // Check immediately
  checkQueueAlerts().catch(error => {
    logger.error('Initial alert check failed:', error);
  });
  
  // Then check periodically
  alertInterval = setInterval(() => {
    checkQueueAlerts().catch(error => {
      logger.error('Periodic alert check failed:', error);
    });
  }, intervalMs);
}

export function stopAlertMonitoring(): void {
  if (alertInterval) {
    clearInterval(alertInterval);
    alertInterval = null;
    logger.info('Stopped queue alert monitoring');
  }
}
