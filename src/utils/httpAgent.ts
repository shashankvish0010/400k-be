/**
 * HTTP Agent with Connection Pooling
 * 
 * Provides reusable HTTP agents with connection pooling for better performance.
 * Used for OpenSearch and other HTTP services that benefit from connection reuse.
 */

import http from 'http';
import https from 'https';
import logger from './logger';

/**
 * HTTP Agent with connection pooling
 * Reuses connections to reduce overhead
 */
export const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 1000, // Initial delay before sending keep-alive probe
  maxSockets: 50, // Maximum number of sockets per host
  maxFreeSockets: 10, // Maximum number of free sockets to keep open
  timeout: 60000, // Socket timeout in milliseconds
  scheduling: 'fifo' // First-in-first-out scheduling
});

/**
 * HTTPS Agent with connection pooling
 * Reuses connections to reduce overhead
 */
export const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 1000,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 60000,
  scheduling: 'fifo',
  rejectUnauthorized: process.env.NODE_ENV === 'production' // Reject unauthorized certs in production
});

/**
 * Get appropriate agent based on URL protocol
 */
export function getAgent(url: string): http.Agent | https.Agent {
  if (url.startsWith('https://')) {
    return httpsAgent;
  }
  return httpAgent;
}

/**
 * Gracefully close all connections
 * Should be called during application shutdown
 */
export function closeAgents(): void {
  try {
    httpAgent.destroy();
    httpsAgent.destroy();
    logger.info('✅ HTTP agents closed');
  } catch (error) {
    logger.warn('⚠️ Error closing HTTP agents:', error);
  }
}

// Log agent stats periodically (optional, for monitoring)
if (process.env.LOG_HTTP_AGENT_STATS === 'true') {
  setInterval(() => {
    logger.debug('📊 HTTP Agent Stats:', {
      http: {
        requests: httpAgent.requests,
        sockets: httpAgent.sockets,
        freeSockets: httpAgent.freeSockets
      },
      https: {
        requests: httpsAgent.requests,
        sockets: httpsAgent.sockets,
        freeSockets: httpsAgent.freeSockets
      }
    });
  }, 60000); // Every minute
}











