import { DataSource } from 'typeorm';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

// const isProduction = process.env.NODE_DB === 'production';
const isProduction = true;

export const AppDataSource = new DataSource({
  type: 'postgres',
  ...(isProduction
    ? {
      url: process.env.DB_URI,
      ssl: {
        rejectUnauthorized: false
      }
    }
    : {
      host: process.env.DB_HOST as string,
      port: parseInt(process.env.DB_PORT as string),
      username: process.env.DB_USERNAME as string,
      password: process.env.DB_PASSWORD as string,
      database: process.env.DB_NAME as string,
    }),
  synchronize: process.env.DB_SYNCHRONIZE === 'true' ? true : false,
  logging: false,
  entities: [
    __filename.endsWith('.js')
      ? path.join(__dirname, '../models/**/*.js')
      : 'src/Database/models/**/*.ts'
  ],
  migrations: [
    __filename.endsWith('.js')
      ? path.join(__dirname, '../migrations/**/*.js')
      : 'src/Database/migrations/**/*.ts'
  ],
  subscribers: [
    __filename.endsWith('.js')
      ? path.join(__dirname, '../subscribers/**/*.js')
      : 'src/Database/subscribers/**/*.ts'
  ],
  // Connection pool settings optimized for memory constraints and remote connections
  extra: {
    max: 5, // Reduced from 20 to save memory
    min: 1, // Reduced from 2
    idleTimeoutMillis: 30000, // 30 seconds - reduced from 5 minutes
    // Increased connection timeout for remote databases (30 seconds)
    // This accounts for network latency and SSL handshake time
    connectionTimeoutMillis: parseInt(process.env.DB_CONNECTION_TIMEOUT || '30000', 10),
    // Additional settings for better connection management
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000, // 10 seconds
    // Query timeout settings
    statement_timeout: 300000, // 5 minutes
    query_timeout: 300000, // 5 minutes
    // Connection retry settings
    retryDelay: 1000, // 1 second
    maxRetries: 3,
  },
}); 