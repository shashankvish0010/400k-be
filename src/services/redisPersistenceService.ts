/**
 * Redis Persistence Service
 * 
 * Monitors and verifies Redis persistence configuration (AOF/RDB)
 * Provides health checks and warnings if persistence is not properly configured
 */

import logger from '../utils/logger';

let persistenceCheckInterval: NodeJS.Timeout | null = null;

/**
 * Check Redis persistence configuration
 * Returns information about AOF and RDB persistence settings
 */
/**
 * Helper to parse Redis CONFIG GET response
 * Redis returns: ['key', 'value'] or { key: 'value' } depending on client
 */
function parseConfigResponse(response: any, key: string): string | null {
  if (!response) return null;
  
  // Handle array response: ['key', 'value']
  if (Array.isArray(response)) {
    const index = response.indexOf(key);
    if (index >= 0 && index < response.length - 1) {
      return response[index + 1];
    }
    return null;
  }
  
  // Handle object response: { key: 'value' }
  if (typeof response === 'object') {
    return response[key] || response[key.toLowerCase()] || null;
  }
  
  return null;
}

export async function checkRedisPersistence(redisClient: any): Promise<{
  aofEnabled: boolean;
  rdbEnabled: boolean;
  aofConfig?: {
    appendonly: string;
    appendfsync: string;
  };
  rdbConfig?: {
    save: string[];
    stopWritesOnBgSaveError: string;
  };
  persistenceEnabled: boolean;
  warning?: string;
}> {
  try {
    // Check AOF configuration
    const aofResponse = await redisClient.configGet('appendonly');
    const appendfsyncResponse = await redisClient.configGet('appendfsync');
    
    // Check RDB configuration
    const saveResponse = await redisClient.configGet('save');
    const stopWritesResponse = await redisClient.configGet('stop-writes-on-bgsave-error');
    
    const appendonly = parseConfigResponse(aofResponse, 'appendonly');
    const appendfsync = parseConfigResponse(appendfsyncResponse, 'appendfsync');
    const save = parseConfigResponse(saveResponse, 'save');
    const stopWrites = parseConfigResponse(stopWritesResponse, 'stop-writes-on-bgsave-error');
    
    const aofEnabled = appendonly === 'yes';
    const rdbEnabled = save !== null && save !== '' && save !== '""';
    
    const persistenceEnabled = aofEnabled || rdbEnabled;
    
    let warning: string | undefined;
    if (!persistenceEnabled) {
      warning = '⚠️ Redis persistence is NOT enabled. Data loss may occur on Redis restart.';
    } else if (!aofEnabled && rdbEnabled) {
      warning = 'ℹ️ Only RDB persistence enabled. Consider enabling AOF for better durability.';
    }
    
    return {
      aofEnabled,
      rdbEnabled,
      aofConfig: aofEnabled ? {
        appendonly: appendonly || 'yes',
        appendfsync: appendfsync || 'unknown'
      } : undefined,
      rdbConfig: rdbEnabled ? {
        save: save ? (typeof save === 'string' ? save.split(' ') : []) : [],
        stopWritesOnBgSaveError: stopWrites || 'unknown'
      } : undefined,
      persistenceEnabled,
      warning
    };
  } catch (error) {
    logger.error('❌ Failed to check Redis persistence configuration:', error);
    return {
      aofEnabled: false,
      rdbEnabled: false,
      persistenceEnabled: false,
      warning: '⚠️ Could not verify Redis persistence configuration. Please check manually.'
    };
  }
}

/**
 * Verify Redis persistence is enabled and log warnings if not
 */
export async function verifyRedisPersistence(redisClient: any): Promise<boolean> {
  const persistenceInfo = await checkRedisPersistence(redisClient);
  
  if (persistenceInfo.persistenceEnabled) {
    logger.info('✅ Redis persistence verified:', {
      aofEnabled: persistenceInfo.aofEnabled,
      rdbEnabled: persistenceInfo.rdbEnabled,
      aofConfig: persistenceInfo.aofConfig,
      rdbConfig: persistenceInfo.rdbConfig
    });
    return true;
  } else {
    logger.warn('⚠️ Redis persistence is NOT enabled!', {
      message: persistenceInfo.warning,
      recommendation: 'Enable AOF or RDB persistence to prevent data loss. See REDIS_PERSISTENCE.md for configuration instructions.'
    });
    return false;
  }
}

/**
 * Start periodic persistence health checks
 */
export function startPersistenceMonitoring(redisClient: any, intervalMinutes: number = 60): void {
  if (persistenceCheckInterval) {
    logger.warn('⚠️ Persistence monitoring already started');
    return;
  }
  
  logger.info(`🔍 Starting Redis persistence monitoring (checks every ${intervalMinutes} minutes)`);
  
  // Initial check
  verifyRedisPersistence(redisClient).catch(err => {
    logger.error('❌ Initial persistence check failed:', err);
  });
  
  // Periodic checks
  persistenceCheckInterval = setInterval(async () => {
    try {
      await verifyRedisPersistence(redisClient);
    } catch (error) {
      logger.error('❌ Periodic persistence check failed:', error);
    }
  }, intervalMinutes * 60 * 1000);
}

/**
 * Stop persistence monitoring
 */
export function stopPersistenceMonitoring(): void {
  if (persistenceCheckInterval) {
    clearInterval(persistenceCheckInterval);
    persistenceCheckInterval = null;
    logger.info('✅ Redis persistence monitoring stopped');
  }
}

/**
 * Get persistence health status for health check endpoint
 */
export async function getPersistenceHealth(redisClient: any): Promise<{
  healthy: boolean;
  persistenceEnabled: boolean;
  aofEnabled: boolean;
  rdbEnabled: boolean;
  warning?: string;
  timestamp: string;
}> {
  const persistenceInfo = await checkRedisPersistence(redisClient);
  
  return {
    healthy: persistenceInfo.persistenceEnabled,
    persistenceEnabled: persistenceInfo.persistenceEnabled,
    aofEnabled: persistenceInfo.aofEnabled,
    rdbEnabled: persistenceInfo.rdbEnabled,
    warning: persistenceInfo.warning,
    timestamp: new Date().toISOString()
  };
}

