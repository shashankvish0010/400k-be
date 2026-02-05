/**
 * PM2 Ecosystem Configuration
 * 
 * Manages both the main API server and chat queue workers
 * Ensures workers are always running and auto-restart on failure
 */

module.exports = {
  apps: [
    {
      name: 'lawfirm-api',
      script: './dist/index.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        // Increase Node.js heap size to prevent system OOM (8GB RAM server)
        // Default is ~1.4GB, setting to 3GB gives more headroom for large JSON operations
        NODE_OPTIONS: '--max-old-space-size=3072'
      },
      env_development: {
        NODE_ENV: 'development'
      },
      // Auto-restart configuration
      autorestart: true,
      watch: false,
      max_memory_restart: '2G',
      min_uptime: '10s', // Minimum uptime before considering app stable
      max_restarts: 10, // Max restarts in 1 minute
      restart_delay: 4000, // Wait 4 seconds before restart

      // Logging
      error_file: './logs/pm2-api-error.log',
      out_file: './logs/pm2-api-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,

      // Health monitoring
      kill_timeout: 5000,
      listen_timeout: 10000,
      shutdown_with_message: true
    },
    {
      name: 'lawfirm-chat-worker',
      script: './dist/workers/chatQueueWorker.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        // Increase Node.js heap size for workers (they process large JSON payloads)
        // Workers handle sanitization of 500+ sources, so need more memory
        NODE_OPTIONS: '--max-old-space-size=2048'
      },
      env_development: {
        NODE_ENV: 'development'
      },
      // Auto-restart configuration - more aggressive for workers
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      min_uptime: '30s', // Workers need more time to initialize (Redis, DB connections)
      max_restarts: 15, // Allow more restarts for workers (they're critical)
      restart_delay: 5000, // Wait 5 seconds before restart (allow Redis/DB to recover)

      // Logging
      error_file: './logs/pm2-worker-error.log',
      out_file: './logs/pm2-worker-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,

      // Health monitoring
      kill_timeout: 10000, // Give workers more time to finish current job
      listen_timeout: 15000,
      shutdown_with_message: true,

      // Worker-specific environment variables
      env_worker: {
        CHAT_QUEUE_CONCURRENCY: '5',
        PRIORITY_CHAT_QUEUE_CONCURRENCY: '3',
        CHAT_QUEUE_STALLED_INTERVAL: '600000' // 10 minutes
      }
    },
    {
      name: 'lawfirm-sqs-worker',
      script: './dist/workers/sqs-embeddings-worker.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        // SQS worker processes PDFs and images, needs good memory
        NODE_OPTIONS: '--max-old-space-size=2048'
      },
      env_development: {
        NODE_ENV: 'development'
      },
      // Auto-restart configuration
      autorestart: true,
      watch: false,
      max_memory_restart: '1536M',
      min_uptime: '30s',
      max_restarts: 15,
      restart_delay: 5000,

      // Logging
      error_file: './logs/pm2-sqs-worker-error.log',
      out_file: './logs/pm2-sqs-worker-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,

      // Health monitoring
      kill_timeout: 10000,
      listen_timeout: 15000,
      shutdown_with_message: true
    }
  ]
};
