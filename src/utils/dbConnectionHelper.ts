import { AppDataSource } from '../Database/config/database';
import logger from './logger';

/**
 * Ensure database connection is active and reconnect if needed
 * Returns true if connection is ready, false if reconnection failed
 */
export async function ensureDbConnection(): Promise<boolean> {
  try {
    // Check if DataSource is initialized
    if (!AppDataSource.isInitialized) {
      logger.warn('⚠️ Database not initialized, attempting to initialize...');
      await AppDataSource.initialize();
      logger.info('✅ Database connection initialized');
      return true;
    }

    // Try a simple query to verify connection is alive
    await AppDataSource.query('SELECT 1');
    return true;
  } catch (error: any) {
    const errorMsg = error?.message || String(error);
    
    // Check if it's a connection error
    if (
      errorMsg.includes('Driver not Connected') ||
      errorMsg.includes('Connection terminated') ||
      errorMsg.includes('ECONNRESET') ||
      errorMsg.includes('timeout') ||
      errorMsg.includes('Connection closed')
    ) {
      logger.warn('⚠️ Database connection lost, attempting to reconnect...', {
        error: errorMsg.substring(0, 200)
      });

      try {
        // Destroy existing connection if initialized
        if (AppDataSource.isInitialized) {
          await AppDataSource.destroy();
        }
        
        // Reinitialize
        await AppDataSource.initialize();
        logger.info('✅ Database connection reestablished');
        return true;
      } catch (reconnectError: any) {
        logger.error('❌ Failed to reconnect to database:', {
          error: reconnectError?.message || String(reconnectError)
        });
        return false;
      }
    }

    // For other errors, rethrow
    throw error;
  }
}

/**
 * Execute a database operation with automatic reconnection and retry
 * @param operation - The database operation to execute
 * @param maxRetries - Maximum number of retry attempts (default: 3)
 * @returns The result of the operation
 */
export async function executeWithDbRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number = 3
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      // Ensure connection is active before each attempt
      const isConnected = await ensureDbConnection();
      if (!isConnected && attempt < maxRetries - 1) {
        // Wait before retry (exponential backoff)
        const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
        logger.warn(`⚠️ Database not connected, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      if (!isConnected) {
        throw new Error('Database connection unavailable after retries');
      }

      // Execute the operation
      return await operation();
    } catch (error: any) {
      lastError = error;
      const errorMsg = error?.message || String(error);

      // Check if it's a connection-related error
      if (
        errorMsg.includes('Driver not Connected') ||
        errorMsg.includes('Connection terminated') ||
        errorMsg.includes('ECONNRESET') ||
        errorMsg.includes('timeout') ||
        errorMsg.includes('Connection closed')
      ) {
        if (attempt < maxRetries - 1) {
          // Wait before retry (exponential backoff)
          const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
          logger.warn(`⚠️ Database connection error (attempt ${attempt + 1}/${maxRetries}), retrying in ${delay}ms:`, {
            error: errorMsg.substring(0, 200)
          });
          await new Promise(resolve => setTimeout(resolve, delay));
          
          // Try to reconnect
          await ensureDbConnection();
        } else {
          logger.error(`❌ Database operation failed after ${maxRetries} attempts:`, {
            error: errorMsg
          });
        }
      } else {
        // For non-connection errors, throw immediately
        throw error;
      }
    }
  }

  throw lastError || new Error('Database operation failed after retries');
}
