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
    process.env.NODE_ENV === 'production'
      ? path.join(__dirname, '../models/**/*.js')
      : 'src/Database/models/**/*.ts'
  ],
  migrations: ['src/Database/migrations/**/*.ts'],
  subscribers: ['src/Database/subscribers/**/*.ts'],
  // Connection pool settings to prevent timeouts
  extra: {
    connectionTimeoutMillis: 60000, // 1 minute
    idleTimeoutMillis: 300000, // 5 minutes
    max: 20, // Maximum number of connections
    min: 2, // Minimum number of connections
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