/**
 * Winston Logger Configuration with Log Rotation
 * Centralized logging utility with automatic rotation, compression, and cleanup
 */

import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import fs from 'fs';
import path from 'path';

// Create logs directory if it doesn't exist
const logsDir = path.join(process.cwd(), 'logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

// Define log levels
const levels = {
  error: 0,
  warn: 1,
  info: 2,
  http: 3,
  debug: 4,
};

// Define colors for each level
const colors = {
  error: 'red',
  warn: 'yellow',
  info: 'green',
  http: 'magenta',
  debug: 'white',
};

// Tell winston that you want to link the colors
winston.addColors(colors);

// Define which transports the logger must use
const transports: winston.transport[] = [
  // Console transport with colorized output
  new winston.transports.Console({
    format: winston.format.combine(
      winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss:ms' }),
      winston.format.colorize({ all: true }),
      winston.format.errors({ stack: true }), // Include stack traces
      winston.format.printf((info) => {
        const { timestamp, level, message, ...meta } = info;

        // Build the base log line
        let logLine = `${timestamp} ${level}: ${message}`;

        // Add metadata if present (excluding internal winston properties)
        const metaKeys = Object.keys(meta).filter(
          key => !['splat', Symbol.for('level'), Symbol.for('message')].includes(key as any)
        );

        if (metaKeys.length > 0) {
          try {
            const metaStr = JSON.stringify(meta, null, 2);
            // Only show metadata if it's not too long (prevent log spam)
            if (metaStr.length < 2000) {
              logLine += `\n${metaStr}`;
            } else {
              // For long metadata, show a summary
              const summary: any = {};
              for (const key of metaKeys.slice(0, 10)) { // Limit to first 10 keys
                const value = meta[key];
                if (typeof value === 'string' && value.length > 100) {
                  summary[key] = value.substring(0, 100) + '...';
                } else {
                  summary[key] = value;
                }
              }
              if (metaKeys.length > 10) {
                summary._truncated = `... and ${metaKeys.length - 10} more properties`;
              }
              logLine += `\n${JSON.stringify(summary, null, 2)}`;
            }
          } catch (err) {
            // If JSON.stringify fails, just show keys
            logLine += `\n[Metadata keys: ${metaKeys.join(', ')}]`;
          }
        }

        return logLine;
      }),
    ),
  }),
];

// Add file transports with rotation only if not in test environment
if (process.env.NODE_ENV !== 'test') {
  // Determine if we're in production
  const isProduction = process.env.NODE_ENV === 'production';

  // Error log with rotation
  // Errors should be rare, so smaller size and longer retention
  transports.push(
    new DailyRotateFile({
      filename: path.join(logsDir, 'error-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      level: 'error',
      maxSize: '20m',                    // Rotate when file reaches 20MB
      maxFiles: isProduction ? '30d' : '14d',  // Keep 30 days in prod, 14 in dev
      zippedArchive: true,               // Compress old logs to save space
      format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss:ms' }),
        winston.format.errors({ stack: true }),
        winston.format.json(),
      ),
    })
  );

  // All logs with rotation
  transports.push(
    new DailyRotateFile({
      filename: path.join(logsDir, 'all-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      maxSize: isProduction ? '100m' : '50m',  // Larger in production
      maxFiles: isProduction ? '14d' : '7d',   // Keep 14 days in prod, 7 in dev
      zippedArchive: true,               // Compress old logs to save space
      format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss:ms' }),
        winston.format.json(),
      ),
    })
  );

  // Log rotation events for monitoring
  const errorRotate = transports[transports.length - 2] as DailyRotateFile;
  const allRotate = transports[transports.length - 1] as DailyRotateFile;

  errorRotate.on('rotate', (oldFilename, newFilename) => {
    console.log(`📦 Error log rotated: ${oldFilename} → ${newFilename}`);
  });

  allRotate.on('rotate', (oldFilename, newFilename) => {
    console.log(`📦 All log rotated: ${oldFilename} → ${newFilename}`);
  });

  errorRotate.on('archive', (zipFilename) => {
    console.log(`🗜️ Error log archived: ${zipFilename}`);
  });

  allRotate.on('archive', (zipFilename) => {
    console.log(`🗜️ All log archived: ${zipFilename}`);
  });

  errorRotate.on('logRemoved', (removedFilename) => {
    console.log(`🗑️ Old error log removed: ${removedFilename}`);
  });

  allRotate.on('logRemoved', (removedFilename) => {
    console.log(`🗑️ Old all log removed: ${removedFilename}`);
  });
}

// Create the logger
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  levels,
  transports,
  // In test environment, don't log
  silent: process.env.NODE_ENV === 'test',
});

// Log initialization
if (process.env.NODE_ENV !== 'test') {
  logger.info('📝 Logger initialized with log rotation', {
    environment: process.env.NODE_ENV || 'development',
    logLevel: logger.level,
    rotation: {
      errorLogs: {
        maxSize: '20m',
        maxFiles: process.env.NODE_ENV === 'production' ? '30d' : '14d',
        compressed: true
      },
      allLogs: {
        maxSize: process.env.NODE_ENV === 'production' ? '100m' : '50m',
        maxFiles: process.env.NODE_ENV === 'production' ? '14d' : '7d',
        compressed: true
      }
    }
  });
}

export default logger;

