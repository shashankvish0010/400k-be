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

// For RedisLabs/BigRedis: maxmemory is 0 but there's a hidden bigredis-max-ram limit
// Allow override via environment variable, or infer from peak memory
const REDIS_MAX_MEMORY_OVERRIDE = process.env.REDIS_MAX_MEMORY_BYTES 
  ? parseInt(process.env.REDIS_MAX_MEMORY_BYTES, 10) 
  : null;

interface RedisMemoryInfo {
  usedMemory: number;
  usedMemoryHuman: string;
  usedMemoryRss: number; // RSS memory (what Redis actually uses from OS)
  usedMemoryRssHuman: string;
  usedMemoryPeak: number; // Peak memory usage
  usedMemoryPeakHuman: string;
  maxMemory: number;
  maxMemoryHuman: string;
  usagePercent: number;
  usagePercentRss: number; // Usage based on RSS (more accurate for OOM)
  status: 'healthy' | 'warning' | 'critical';
  memFragmentationRatio?: number; // Memory fragmentation ratio
  limitInferred?: boolean; // True if maxMemory was inferred (RedisLabs/BigRedis case)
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
    
    // Parse all memory metrics for accurate calculation
    const usedMemoryMatch = info.match(/used_memory:(\d+)/);
    const usedMemoryHumanMatch = info.match(/used_memory_human:([^\r\n]+)/);
    const usedMemoryRssMatch = info.match(/used_memory_rss:(\d+)/);
    const usedMemoryRssHumanMatch = info.match(/used_memory_rss_human:([^\r\n]+)/);
    const usedMemoryPeakMatch = info.match(/used_memory_peak:(\d+)/);
    const usedMemoryPeakHumanMatch = info.match(/used_memory_peak_human:([^\r\n]+)/);
    const maxMemoryMatch = info.match(/maxmemory:(\d+)/);
    const memFragmentationRatioMatch = info.match(/mem_fragmentation_ratio:([\d.]+)/);
    
    const usedMemory = usedMemoryMatch ? parseInt(usedMemoryMatch[1], 10) : 0;
    const usedMemoryHuman = usedMemoryHumanMatch ? usedMemoryHumanMatch[1].trim() : 'unknown';
    const usedMemoryRss = usedMemoryRssMatch ? parseInt(usedMemoryRssMatch[1], 10) : 0;
    const usedMemoryRssHuman = usedMemoryRssHumanMatch ? usedMemoryRssHumanMatch[1].trim() : 'unknown';
    const usedMemoryPeak = usedMemoryPeakMatch ? parseInt(usedMemoryPeakMatch[1], 10) : 0;
    const usedMemoryPeakHuman = usedMemoryPeakHumanMatch ? usedMemoryPeakHumanMatch[1].trim() : 'unknown';
    let maxMemory = maxMemoryMatch ? parseInt(maxMemoryMatch[1], 10) : 0;
    const memFragmentationRatio = memFragmentationRatioMatch ? parseFloat(memFragmentationRatioMatch[1]) : undefined;
    
    // Handle RedisLabs/BigRedis case: maxmemory is 0 but there's a hidden bigredis-max-ram limit
    // Use REDIS_MAX_MEMORY_BYTES environment variable directly when maxmemory is 0
    let limitInferred = false;
    if (maxMemory === 0) {
      if (REDIS_MAX_MEMORY_OVERRIDE && REDIS_MAX_MEMORY_OVERRIDE > 0) {
        limitInferred = true;
        maxMemory = REDIS_MAX_MEMORY_OVERRIDE;
        logger.debug(`Using REDIS_MAX_MEMORY_BYTES=${formatBytes(maxMemory)} for RedisLabs/BigRedis limit`);
      } else {
        // If REDIS_MAX_MEMORY_BYTES is not set, log a warning and use 0 (unlimited)
        logger.warn('⚠️ Redis maxmemory is 0 (RedisLabs/BigRedis detected) but REDIS_MAX_MEMORY_BYTES is not set. Memory percentage calculation will be 0%. Please set REDIS_MAX_MEMORY_BYTES in your .env file.');
      }
    }
    
    // Calculate usage percentage - use RSS for more accurate OOM prediction
    // Redis OOM errors are based on RSS memory, not just used_memory
    const usagePercent = maxMemory > 0 ? (usedMemory / maxMemory) * 100 : 0;
    const usagePercentRss = maxMemory > 0 && usedMemoryRss > 0 ? (usedMemoryRss / maxMemory) * 100 : usagePercent;
    
    // Determine status - use RSS percentage as it's more accurate for OOM
    // RSS memory is what Redis actually uses from the OS and what triggers OOM
    const effectiveUsagePercent = usagePercentRss;
    let status: 'healthy' | 'warning' | 'critical' = 'healthy';
    if (effectiveUsagePercent >= CRITICAL_THRESHOLD_PERCENT) {
      status = 'critical';
    } else if (effectiveUsagePercent >= WARNING_THRESHOLD_PERCENT) {
      status = 'warning';
    }
    
    return {
      usedMemory,
      usedMemoryHuman,
      usedMemoryRss,
      usedMemoryRssHuman,
      usedMemoryPeak,
      usedMemoryPeakHuman,
      maxMemory,
      maxMemoryHuman: maxMemory > 0 ? formatBytes(maxMemory) + (limitInferred ? ' (inferred)' : '') : 'unlimited',
      usagePercent: Math.round(usagePercent * 100) / 100,
      usagePercentRss: Math.round(usagePercentRss * 100) / 100,
      status,
      memFragmentationRatio,
      limitInferred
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
      usedMemoryRss: memoryInfo.usedMemoryRssHuman,
      maxMemory: memoryInfo.maxMemoryHuman,
      usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`,
      usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`,
      memFragmentationRatio: memoryInfo.memFragmentationRatio?.toFixed(2),
      peakMemory: memoryInfo.usedMemoryPeakHuman,
      recommendation: 'Immediate action required: 1) Run cleanup, 2) Upgrade Redis plan, 3) Reduce job retention'
    });
  } else if (memoryInfo.status === 'warning') {
    logger.warn('⚠️ WARNING: Redis memory usage is high', {
      usedMemory: memoryInfo.usedMemoryHuman,
      usedMemoryRss: memoryInfo.usedMemoryRssHuman,
      maxMemory: memoryInfo.maxMemoryHuman,
      usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`,
      usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`,
      memFragmentationRatio: memoryInfo.memFragmentationRatio?.toFixed(2),
      recommendation: 'Consider running cleanup or reducing job retention'
    });
  } else {
    logger.debug('✅ Redis memory usage is healthy', {
      usedMemory: memoryInfo.usedMemoryHuman,
      usedMemoryRss: memoryInfo.usedMemoryRssHuman,
      maxMemory: memoryInfo.maxMemoryHuman,
      usagePercent: `${memoryInfo.usagePercent.toFixed(1)}%`,
      usagePercentRss: `${memoryInfo.usagePercentRss.toFixed(1)}%`,
      memFragmentationRatio: memoryInfo.memFragmentationRatio?.toFixed(2)
    });
  }
}

