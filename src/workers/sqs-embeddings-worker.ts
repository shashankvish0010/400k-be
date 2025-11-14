import dotenv from 'dotenv';
import { AppDataSource } from '../Database/config/database';
import { ingestionWorker } from './ingestionWorker';

dotenv.config();

async function main() {
  try {
    await AppDataSource.initialize();
    // eslint-disable-next-line no-console
    console.log('✅ Database connection established (worker)');
    await ingestionWorker.start();
    // eslint-disable-next-line no-console
    console.log('🧵 SQS embeddings worker started');
  } catch (error: any) {
    // eslint-disable-next-line no-console
    console.error('❌ Worker failed to start:', error?.message || error);
    process.exit(1);
  }
}

function setupGracefulShutdown() {
  const shutdown = async (signal: string) => {
    // eslint-disable-next-line no-console
    console.log(`⚠️  Received ${signal}, shutting down worker...`);
    try {
      ingestionWorker.stop();
      if (AppDataSource.isInitialized) {
        await AppDataSource.destroy();
      }
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Handle unhandled promise rejections to prevent worker crashes
process.on('unhandledRejection', (reason: any, promise: Promise<any>) => {
  console.error('❌ Unhandled Promise Rejection:', reason);
  if (reason?.stack) {
    console.error('Stack:', reason.stack);
  }
  // Don't exit - let the loop continue and handle the error
  // The worker loop has its own error handling
});

// Handle uncaught exceptions (but don't exit immediately)
process.on('uncaughtException', (error: Error) => {
  console.error('❌ Uncaught Exception:', error);
  console.error('Stack:', error.stack);
  // Don't exit - let the loop continue
  // Only exit on critical errors that prevent the worker from functioning
});

setupGracefulShutdown();
void main();


