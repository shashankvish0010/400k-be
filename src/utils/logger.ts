/**
 * Winston Logger Configuration
 * Centralized logging utility for the application
 */

import winston from 'winston';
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

// Add file transports only if not in test environment
if (process.env.NODE_ENV !== 'test') {
  transports.push(
    // File transport for errors
    new winston.transports.File({
      filename: path.join(logsDir, 'error.log'),
      level: 'error',
      format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss:ms' }),
        winston.format.json(),
      ),
    }),
    // File transport for all logs
    new winston.transports.File({
      filename: path.join(logsDir, 'all.log'),
      format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss:ms' }),
        winston.format.json(),
      ),
    })
  );
}

// Create the logger
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  levels,
  transports,
  // In test environment, don't log
  silent: process.env.NODE_ENV === 'test',
});

export default logger;

