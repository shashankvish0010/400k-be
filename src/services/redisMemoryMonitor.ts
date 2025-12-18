/**
 * Redis Memory Monitor
 * 
 * Monitors Redis memory usage and provides alerts when approaching limits
 * Helps prevent OOM errors by providing early warnings
 */

import logger from '../utils/logger';
import { getSharedRedisClient } from './redisConnectionManager';

let monitoringInterval: NodeJS.Timeout | null = null;
const MONITORING_INTERVAL_MS = 5 * 60 * 1000; // Check every 5 minutes
const WARNING_THRESHOLD_PERCENT = 80; // Warn at 80% memory usage
const CRITICAL_THRESHOLD_PERCENT = 90; // Critical at 90% memory usage

interface RedisMemoryInfo {
  usedMemory: number;
  usedMemoryHuman: string;
  maxMemory: number;
  maxMemoryHuman: string;
  usagePercent: number;
  status: 'healthy' | 'warning' | 'critical';
}

/**
 * Get Redis memory information
 */
export async function getRedisMemoryInfo(): Promise<RedisMemoryInfo | null> {
  try {
    const client = await getSharedRedisClient();
    if (!client) {
      return null;
    }

    // Get memory info from Redis
    const info = await client.info('memory');
    
    // Parse memory info
    const usedMemoryMatch = info.match(/used_memory:(\d+)/);
    const usedMemoryHumanMatch = info.match(/used_memory_human:([^\r\n]+)/);
    const maxMemoryMatch = info.match(/maxmemory:(\d+)/);
    
    const usedMemory = usedMemoryMatch ? parseInt(usedMemoryMatch[1], 10) : 0;
    const usedMemoryHuman = usedMemoryHumanMatch ? usedMemoryHumanMatch[1].trim() : 'unknown';
    const maxMemory = maxMemoryMatch ? parseInt(maxMemoryMatch[1], 10) : 0;
    
    // Calculate usage percentage
    const usagePercent = maxMemory > 0 ? (usedMemory / maxMemory) * 100 : 0;
    
    // Determine status
    let status: 'healthy' | 'warning' | 'critical' = 'healthy';
    if (usagePercent >= CRITICAL_THRESHOLD_PERCENT) {
      status = 'critical';
    } else if (usagePercent >= WARNING_THRESHOLD_PERCENT) {
      status = 'warning';
    }
    
    return {
      usedMemory,
      usedMemoryHuman,
      maxMemory,
      maxMemoryHuman: maxMemory > 0 ? formatBytes(maxMemory) : 'unlimited',
      usagePercent: Math.round(usagePercent * 100) / 100,
      status
    };
  } catch (error: any) {
    logger.warn('⚠️ Failed to get Redis memory info:', error?.message || String(error));
    return null;
  }
}

/**
 * Format bytes to human-readable format
 */
function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i];
}

/**
 * Start monitoring Redis memory usage
 */
export function startRedisMemoryMonitoring(): void {
  if (monitoringInterval) {
    logger.warn('⚠️ Redis memory monitoring already started');
    return;
  }

  logger.info('📊 Starting Redis memory monitoring (checks every 5 minutes)');
  
  // Check immediately
  checkRedisMemory();
  
  // Then check every 5 minutes
  monitoringInterval = setInterval(async () => {
    await checkRedisMemory();
  }, MONITORING_INTERVAL_MS);
}

/**
 * Stop monitoring Redis memory usage
 */
export function stopRedisMemoryMonitoring(): void {
  if (monitoringInterval) {
    clearInterval(monitoringInterval);
    monitoringInterval = null;
    logger.info('✅ Redis memory monitoring stopped');
  }
}

/**
 * Check Redis memory and log warnings if needed
 */
async function checkRedisMemory(): Promise<void> {
  const memoryInfo = await getRedisMemoryInfo();
  
  if (!memoryInfo) {
    return;
  }
  
  if (memoryInfo.status === 'critical') {
    logger.error('🚨 CRITICAL: Redis memory usage is very high!', {
      usedMemory: memoryInfo.usedMemoryHuman,
      maxMemory: memoryInfo.maxMemoryHuman,
      usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`,
      recommendation: 'Immediate action required: 1) Run cleanup, 2) Upgrade Redis plan, 3) Reduce job retention'
    });
  } else if (memoryInfo.status === 'warning') {
    logger.warn('⚠️ WARNING: Redis memory usage is high', {
      usedMemory: memoryInfo.usedMemoryHuman,
      maxMemory: memoryInfo.maxMemoryHuman,
      usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`,
      recommendation: 'Consider running cleanup or reducing job retention'
    });
  } else {
    logger.debug('✅ Redis memory usage is healthy', {
      usedMemory: memoryInfo.usedMemoryHuman,
      maxMemory: memoryInfo.maxMemoryHuman,
      usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`
    });
  }
}

