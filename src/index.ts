import 'reflect-metadata';
import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { AppDataSource } from './Database/config/database';
import versionRouter from './routes/versionRouter';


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
  console.log(`🔵 ${new Date().toISOString()} - ${req.method} ${req.url}`);
  
  // Override res.end to log response
  const originalEnd = res.end.bind(res);
  res.end = function(chunk?: any, encoding?: any, cb?: any) {
    const duration = Date.now() - start;
    const statusColor = res.statusCode >= 400 ? '🔴' : res.statusCode >= 300 ? '🟡' : '🟢';
    console.log(`${statusColor} ${new Date().toISOString()} - ${req.method} ${req.url} - ${res.statusCode} - ${duration}ms`);
    return originalEnd(chunk, encoding, cb);
  };
  
  next();
});

// Initialize database connection
AppDataSource.initialize()
  .then(async () => {
    console.log('✅ Database connection established successfully');
    // Note: SQS worker runs on separate dyno via npm run dev:worker
    
    // Optionally start S3 discovery worker
    if (process.env.ENABLE_S3_DISCOVERY_WORKER === 'true') {
      const { s3DiscoveryWorker } = await import('./workers/s3DiscoveryWorker');
      await s3DiscoveryWorker.start();
      console.log('✅ S3 Discovery Worker started');
    }
  })
  .catch((error: any) => {
    console.error('❌ Error during database connection:', error);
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
app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({
    status: 'healthy',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    database: AppDataSource.isInitialized ? 'connected' : 'disconnected',
    environment: process.env.NODE_ENV || 'development',
    version: process.env.API_VERSION || 'v1'
  });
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
  console.error('❌ Error:', err.message);
  console.error('Stack:', err.stack);
  
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong',
    timestamp: new Date().toISOString()
  });
});

// Start server
app.listen(PORT, () => {
  console.log('🚀 ======================================');
  console.log(`   LawFirm AI Backend Server Started`);
  console.log('🚀 ======================================');
  console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`🔗 Server URL: http://localhost:${PORT}`);
  console.log(`💚 Health check: http://localhost:${PORT}/health`);
  console.log(`🔧 API Base: http://localhost:${PORT}/api/v1`);
  console.log('🚀 ======================================');
});

export default app; 