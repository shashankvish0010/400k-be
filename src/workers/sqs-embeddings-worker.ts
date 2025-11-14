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
  // Check if this is a pdf-parse FormatError (corrupted PDF)
  const errorMsg = String(reason?.message || reason || '');
  const errorStack = String(reason?.stack || '');
  const errorName = String(reason?.name || '');
  
  const isPdfError = errorMsg.includes('pdf') ||
                     errorMsg.includes('FormatError') ||
                     errorMsg.includes('Bad encoding') ||
                     errorMsg.includes('flate stream') ||
                     errorMsg.includes('pdf.worker.js') ||
                     errorStack.includes('pdf.worker.js') ||
                     errorName === 'FormatError';
  
  if (isPdfError) {
    // Suppress pdf-parse worker errors - they're handled in the processing code
    console.warn('⚠️ Suppressed unhandled pdf-parse error (corrupted PDF):', errorMsg.substring(0, 200));
    return; // Don't log as error, just continue
  }
  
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


