import 'reflect-metadata';
import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { AppDataSource } from './Database/config/database';
import versionRouter from './routes/versionRouter';
import logger from './utils/logger';
import { closeAgents } from './utils/httpAgent';
import { s3DiscoveryWorker } from './workers/s3DiscoveryWorker';
import { getSharedRedisClient } from './services/redisConnectionManager';
import { startChatWorkers } from './workers/chatQueueWorker';
import { startMemoryFlushCron } from './services/memoryFlushCron';
import { startMessageFlushCron } from './services/messageFlushCron';
import { startQueueCleanupCron } from './services/queueCleanupCron';
import { startProgressCleanupCron } from './services/progressCleanupCron';
import { startMasterSlaveCleanupCron } from './services/masterslaveCleanupCron';
import { startRAGCacheCleanupCron } from './services/ragCacheCleanupCron';
import { startRedisMemoryMonitoring } from './services/redisMemoryMonitor';
import { startAlertMonitoring } from './services/queueObservabilityService';
import { isRedisAvailable } from './services/redisConnectionManager';
import { getPersistenceHealth } from './services/redisPersistenceService';
import { disconnectRedis } from './services/ragCacheService';
import { stopChatWorkers } from './workers/chatQueueWorker';
import { stopMemoryFlushCron } from './services/memoryFlushCron';
import { stopMessageFlushCron } from './services/messageFlushCron';
import { stopQueueCleanupCron } from './services/queueCleanupCron';
import { stopProgressCleanupCron } from './services/progressCleanupCron';
import { stopMasterSlaveCleanupCron } from './services/masterslaveCleanupCron';
import { stopRAGCacheCleanupCron } from './services/ragCacheCleanupCron';
import { stopRedisMemoryMonitoring } from './services/redisMemoryMonitor';
import { stopPersistenceMonitoring } from './services/redisPersistenceService';
import { stopAlertMonitoring } from './services/queueObservabilityService';
import { closeRedisMemory, redisClient } from './services/redisMemoryService';
import { closeQueues } from './services/queueService';
import { closeSharedRedisConnection } from './services/redisConnectionManager';

// Load environment variables
dotenv.config();

// Create Express application
const app: Application = express();
const PORT = process.env.PORT || 5000;

// Security and CORS middleware
app.use(helmet()); // Security headers
app.use(cors()); // Enable CORS

// Body parsing middleware
app.use(express.json({ limit: '100mb' })); // Parse JSON bodies
app.use(express.urlencoded({ extended: true, limit: '100mb' })); // Parse URL-encoded bodies

// Request logging middleware
app.use((req: Request, res: Response, next: any) => {
  const start = Date.now();

  // Log the incoming request
  logger.http(`${req.method} ${req.url}`);

  // Override res.end to log response
  const originalEnd = res.end.bind(res);
  res.end = function (chunk?: any, encoding?: any, cb?: any) {
    const duration = Date.now() - start;
    if (res.statusCode >= 400) {
      logger.error(`${req.method} ${req.url} - ${res.statusCode} - ${duration}ms`);
    } else if (res.statusCode >= 300) {
      logger.warn(`${req.method} ${req.url} - ${res.statusCode} - ${duration}ms`);
    } else {
      logger.http(`${req.method} ${req.url} - ${res.statusCode} - ${duration}ms`);
    }
    return originalEnd(chunk, encoding, cb);
  };

  next();
});

// Initialize database connection with retry logic
async function initializeDatabaseWithRetry(maxRetries: number = 3, delayMs: number = 2000): Promise<void> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (!AppDataSource.isInitialized) {
        await AppDataSource.initialize();
      }
      logger.info('Database connection established successfully');
      return;
    } catch (error: any) {
      const errorMessage = error?.message || String(error) || 'Unknown error';
      const isTimeoutError = errorMessage.includes('timeout') ||
        errorMessage.includes('Connection terminated');

      if (attempt < maxRetries) {
        logger.warn(`⚠️ Database connection attempt ${attempt}/${maxRetries} failed, retrying in ${delayMs}ms...`, {
          error: isTimeoutError ? 'Connection timeout' : errorMessage.substring(0, 200),
          nextAttempt: attempt + 1
        });
        await new Promise(resolve => setTimeout(resolve, delayMs));
        // Exponential backoff
        delayMs = Math.min(delayMs * 1.5, 10000);
      } else {
        // Final attempt failed
        logger.error('❌ Database connection failed after all retry attempts:', {
          error: errorMessage,
          attempts: maxRetries,
          recommendation: 'Check database credentials, network connectivity, and firewall settings'
        });
        throw error;
      }
    }
  }
}

initializeDatabaseWithRetry()
  .then(async () => {
    // Note: SQS worker runs on separate dyno via npm run dev:worker

    // Optionally start S3 discovery worker
    if (process.env.ENABLE_S3_DISCOVERY_WORKER === 'true') {
      await s3DiscoveryWorker.start();
      logger.info('S3 Discovery Worker started');
    }

    // Initialize shared Redis connection manager (for memory and cache services)
    try {
      await getSharedRedisClient();
      logger.info('✅ Shared Redis connection manager initialized');
    } catch (error) {
      logger.error('❌ Failed to initialize shared Redis connection manager:', error);
      // Continue - services will fall back to DB/in-memory
    }

    // Start chat queue workers
    try {
      await startChatWorkers();
      logger.info('✅ Chat queue workers started');
    } catch (error) {
      logger.error('❌ Failed to start chat queue workers:', error);
    }

    // Start memory flush cron job
    try {
      startMemoryFlushCron();
      logger.info('✅ Memory flush cron job started');
    } catch (error) {
      logger.error('❌ Failed to start memory flush cron:', error);
    }

    // Start message flush cron job (write-behind caching)
    try {
      startMessageFlushCron();
      logger.info('✅ Message flush cron job started');
    } catch (error) {
      logger.error('❌ Failed to start message flush cron:', error);
    }

    // Start queue cleanup cron job (prevents Redis OOM)
    try {
      startQueueCleanupCron();
      logger.info('✅ Queue cleanup cron job started');
    } catch (error) {
      logger.error('❌ Failed to start queue cleanup cron:', error);
    }

    // Start progress cleanup cron job (cleans old BullMQ job progress data)
    try {
      startProgressCleanupCron();
      logger.info('✅ Progress cleanup cron job started');
    } catch (error) {
      logger.error('❌ Failed to start progress cleanup cron:', error);
    }

    // Start master-slave cleanup cron job (cleans intermediate results)
    try {
      startMasterSlaveCleanupCron();
      logger.info('✅ Master-slave cleanup cron job started');
    } catch (error) {
      logger.error('❌ Failed to start master-slave cleanup cron:', error);
    }

    // Start RAG cache cleanup cron job (cleans expired cache entries)
    try {
      startRAGCacheCleanupCron();
      logger.info('✅ RAG cache cleanup cron job started');
    } catch (error) {
      logger.error('❌ Failed to start RAG cache cleanup cron:', error);
    }

    // Start Redis memory monitoring (alerts before OOM)
    try {
      startRedisMemoryMonitoring();
      logger.info('✅ Redis memory monitoring started');
    } catch (error) {
      logger.error('❌ Failed to start Redis memory monitoring:', error);
    }

    // Start queue observability monitoring
    try {
      startAlertMonitoring(5 * 60 * 1000); // Check every 5 minutes
      logger.info('✅ Queue observability monitoring started');
    } catch (error) {
      logger.error('❌ Failed to start queue observability:', error);
    }
  })
  .catch((error: any) => {
    logger.error('Error during database connection:', error);
    process.exit(1); // Exit if database connection fails
  });

// API Routes
app.use('/api/v1', versionRouter);

// Root endpoint
app.get('/', (req: Request, res: Response) => {
  res.json({
    message: 'Welcome to LawFirm AI Backend Server',
    version: process.env.API_VERSION || 'v1',
    status: 'running',
    timestamp: new Date().toISOString(),
    endpoints: {
      health: '/health',
      api: '/api/v1',
      docs: '/api/v1/docs' // Future documentation endpoint
    }
  });
});

// Health check endpoint
app.get('/health', async (req: Request, res: Response) => {
  // Check Redis connection health
  let redisHealth = 'unknown';
  try {
    redisHealth = isRedisAvailable() ? 'connected' : 'disconnected';
  } catch (error) {
    redisHealth = 'error';
  }

  res.status(200).json({
    status: 'healthy',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    database: AppDataSource.isInitialized ? 'connected' : 'disconnected',
    redis: redisHealth,
    environment: process.env.NODE_ENV || 'development',
    version: process.env.API_VERSION || 'v1'
  });
});

// Redis persistence health check endpoint
app.get('/health/redis-persistence', async (req: Request, res: Response) => {
  try {
    const redisClient = await getSharedRedisClient();

    if (!redisClient) {
      return res.status(503).json({
        status: 'unavailable',
        message: 'Redis client not initialized',
        timestamp: new Date().toISOString()
      });
    }

    const health = await getPersistenceHealth(redisClient);
    const statusCode = health.healthy ? 200 : 503;

    return res.status(statusCode).json({
      status: health.healthy ? 'healthy' : 'unhealthy',
      ...health
    });
  } catch (error: any) {
    return res.status(500).json({
      status: 'error',
      message: 'Failed to check Redis persistence',
      error: error?.message,
      timestamp: new Date().toISOString()
    });
  }
});

// Memory monitoring endpoint
app.get('/health/memory', (req: Request, res: Response) => {
  const usage = process.memoryUsage();
  const uptime = process.uptime();

  res.json({
    memory: {
      heapUsed: `${Math.round(usage.heapUsed / 1024 / 1024)}MB`,
      heapTotal: `${Math.round(usage.heapTotal / 1024 / 1024)}MB`,
      external: `${Math.round(usage.external / 1024 / 1024)}MB`,
      rss: `${Math.round(usage.rss / 1024 / 1024)}MB`
    },
    process: {
      uptime: `${Math.round(uptime)}s`,
      pid: process.pid,
      platform: process.platform,
      nodeVersion: process.version
    },
    environment: {
      nodeEnv: process.env.NODE_ENV || 'development',
      maxOldSpaceSize: process.env.NODE_OPTIONS?.includes('--max-old-space-size') ?
        process.env.NODE_OPTIONS.match(/--max-old-space-size=(\d+)/)?.[1] + 'MB' : 'default'
    }
  });
});

// 404 handler for undefined routes
app.use('*', (req: Request, res: Response) => {
  res.status(404).json({
    error: 'Route not found',
    message: `The requested endpoint ${req.originalUrl} does not exist`,
    path: req.originalUrl,
    method: req.method,
    availableEndpoints: [
      '/',
      '/health',
      '/api/v1/*'
    ]
  });
});

// Global error handling middleware
app.use((err: Error, req: Request, res: Response, next: any) => {
  logger.error('Error:', err.message);
  logger.error('Stack:', err.stack);

  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong',
    timestamp: new Date().toISOString()
  });
});

// Start server
const server = app.listen(PORT, () => {
  logger.info('======================================');
  logger.info('LawFirm AI Backend Server Started');
  logger.info('======================================');
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
  logger.info(`Server URL: http://localhost:${PORT}`);
  logger.info(`Health check: http://localhost:${PORT}/health`);
  logger.info(`API Base: http://localhost:${PORT}/api/v1`);
  logger.info('======================================');
});

// Graceful shutdown handler
const gracefulShutdown = async (signal: string) => {
  logger.info(`\n🛑 Received ${signal}, starting graceful shutdown...`);

  // Stop accepting new requests
  server.close(() => {
    logger.info('✅ HTTP server closed');
  });

  // Close HTTP agents (OpenSearch connections)
  closeAgents();

  // Close database connections
  if (AppDataSource.isInitialized) {
    try {
      await AppDataSource.destroy();
      logger.info('✅ Database connections closed');
    } catch (error) {
      logger.error('❌ Error closing database connections:', error);
    }
  }

  // Close Redis connection if available
  try {
    await disconnectRedis();
    logger.info('✅ Redis cache connection closed');
  } catch (error) {
    // Redis may not be configured, ignore
  }

  // Close chat queue workers
  try {
    await stopChatWorkers();
    logger.info('✅ Chat queue workers stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping chat queue workers:', error);
  }

  // Stop memory flush cron
  try {
    stopMemoryFlushCron();
    logger.info('✅ Memory flush cron stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping memory flush cron:', error);
  }

  // Stop message flush cron
  try {
    stopMessageFlushCron();
    logger.info('✅ Message flush cron stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping message flush cron:', error);
  }

  // Stop queue cleanup cron
  try {
    stopQueueCleanupCron();
    logger.info('✅ Queue cleanup cron stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping queue cleanup cron:', error);
  }

  // Stop progress cleanup cron
  try {
    stopProgressCleanupCron();
    logger.info('✅ Progress cleanup cron stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping progress cleanup cron:', error);
  }

  // Stop master-slave cleanup cron
  try {
    stopMasterSlaveCleanupCron();
    logger.info('✅ Master-slave cleanup cron stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping master-slave cleanup cron:', error);
  }

  // Stop RAG cache cleanup cron
  try {
    stopRAGCacheCleanupCron();
    logger.info('✅ RAG cache cleanup cron stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping RAG cache cleanup cron:', error);
  }

  // Stop Redis memory monitoring
  try {
    stopRedisMemoryMonitoring();
    logger.info('✅ Redis memory monitoring stopped');
  } catch (error) {
    logger.warn('⚠️ Error stopping Redis memory monitoring:', error);
  }

  // Stop Redis persistence monitoring
  try {
    stopPersistenceMonitoring();
    logger.info('✅ Redis persistence monitoring stopped');
  } catch (error) {
    // Ignore - monitoring may not be running
  }

  // Stop queue observability monitoring
  try {
    stopAlertMonitoring();
    logger.info('✅ Queue observability monitoring stopped');
  } catch (error) {
    // Ignore - monitoring may not be running
  }

  // Close Redis memory service
  try {
    // Flush Redis memory to DB before closing Redis
    await closeRedisMemory();
    logger.info('✅ Redis memory service closed');
  } catch (error) {
    logger.warn('⚠️ Error closing Redis memory service:', error);
  }

  // Close queue connections
  try {
    await closeQueues();
    logger.info('✅ Queue connections closed');
  } catch (error) {
    logger.warn('⚠️ Error closing queues:', error);
  }

  // Close shared Redis connection
  try {
    await closeSharedRedisConnection();
    logger.info('✅ Shared Redis connection closed');
  } catch (error) {
    logger.warn('⚠️ Error closing shared Redis connection:', error);
  }

  logger.info('✅ Graceful shutdown complete');
  process.exit(0);
};

// Handle shutdown signals
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught errors
process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
  // EIO (write error) = stdout/IPC pipe is broken (e.g. ts-node-dev restarting).
  // Swallow silently — logging more EIO errors would just trigger more EIO errors.
  if (error.code === 'EIO' || error.code === 'ERR_IPC_CHANNEL_CLOSED' || error.code === 'EPIPE') {
    return; // Do NOT call gracefulShutdown — the process is already dying.
  }
  try {
    logger.error('❌ Uncaught Exception:', error);
  } catch (_logErr) {
    // If the logger itself fails, at least try stderr which is more resilient
    process.stderr.write(`[FATAL] Uncaught Exception: ${error?.message || error}\n`);
  }
  gracefulShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
  // Don't exit on unhandled rejection, just log it
});

export default app; 