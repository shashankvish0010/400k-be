const redis = require('redis');
const { Queue } = require('bullmq');
require('dotenv').config();

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const client = redis.createClient({ url: REDIS_URL });

// BullMQ connection options
const getBullMQConnection = () => {
  const url = new URL(REDIS_URL);
  return {
    host: url.hostname,
    port: parseInt(url.port) || 6379,
    password: url.password || undefined,
    ...(url.protocol === 'rediss:' && { tls: {} })
  };
};

// Metadata keys that BullMQ uses (not job hashes)
const METADATA_KEYS = [
  'completed',
  'failed',
  'active',
  'wait',
  'waiting',
  'delayed',
  'paused',
  'meta',
  'id',
  'events',
  'priority',
  'stalled-check',
  'limiter'
];

function isMetadataKey(key) {
  const parts = key.split(':');
  const lastPart = parts[parts.length - 1];
  return METADATA_KEYS.includes(lastPart) || key.includes(':meta') || key.includes(':events');
}

async function cleanupProgressDirect() {
  await client.connect();
  
  console.log('🔍 Finding jobs with progress data...\n');
  console.log('📌 Using two methods: BullMQ API (recommended) and direct Redis scan (fallback)\n');
  
  // Method 1: Use BullMQ API (more reliable)
  console.log('=== Method 1: Using BullMQ API ===');
  let totalCleaned = 0;
  let totalSizeFreed = 0;
  
  try {
    const queues = [
      new Queue('chat-processing', { connection: getBullMQConnection() }),
      new Queue('chat-processing-priority', { connection: getBullMQConnection() })
    ];
    
    for (const queue of queues) {
      const queueName = queue.name;
      console.log(`\n📋 Processing queue: ${queueName}`);
      
      // Get completed jobs
      const completedJobs = await queue.getJobs(['completed'], 0, 100);
      console.log(`   Found ${completedJobs.length} completed jobs`);
      
      for (const job of completedJobs) {
        try {
          if (job.progress) {
            const progressStr = typeof job.progress === 'string' ? job.progress : JSON.stringify(job.progress);
            const progressSize = Buffer.byteLength(progressStr, 'utf8');
            
            const finishedOn = job.finishedOn || job.processedOn || 0;
            const now = Date.now();
            const age = finishedOn > 0 ? now - finishedOn : 0;
            
            // Clean if older than 1 hour
            if (age > 3600000 || !finishedOn) {
              await job.updateProgress(null);
              totalCleaned++;
              totalSizeFreed += progressSize;
              const ageHours = finishedOn > 0 ? (age / 3600000).toFixed(1) : 'unknown';
              console.log(`   ✅ Cleaned ${job.id} (${(progressSize / 1024).toFixed(2)} KB, age: ${ageHours}h)`);
            }
          }
        } catch (error) {
          console.error(`   ⚠️ Error cleaning job ${job.id}:`, error?.message);
        }
      }
      
      // Get failed jobs
      const failedJobs = await queue.getJobs(['failed'], 0, 50);
      console.log(`   Found ${failedJobs.length} failed jobs`);
      
      for (const job of failedJobs) {
        try {
          if (job.progress) {
            const progressStr = typeof job.progress === 'string' ? job.progress : JSON.stringify(job.progress);
            const progressSize = Buffer.byteLength(progressStr, 'utf8');
            
            const finishedOn = job.finishedOn || job.processedOn || 0;
            const now = Date.now();
            const age = finishedOn > 0 ? now - finishedOn : 0;
            
            // Clean if older than 6 hours
            if (age > 6 * 3600000 || !finishedOn) {
              await job.updateProgress(null);
              totalCleaned++;
              totalSizeFreed += progressSize;
              const ageHours = finishedOn > 0 ? (age / 3600000).toFixed(1) : 'unknown';
              console.log(`   ✅ Cleaned ${job.id} (${(progressSize / 1024).toFixed(2)} KB, age: ${ageHours}h)`);
            }
          }
        } catch (error) {
          console.error(`   ⚠️ Error cleaning job ${job.id}:`, error?.message);
        }
      }
      
      await queue.close();
    }
  } catch (error) {
    console.error('❌ Error using BullMQ API:', error?.message);
    console.log('\n=== Falling back to direct Redis scan ===');
    
    // Fallback to direct Redis scan
    const queuePatterns = [
      'bull:chat-processing:*',
      'bull:chat-processing-priority:*'
    ];
    
    let totalScanned = 0;
    const processedKeys = new Set();
    
    for (const pattern of queuePatterns) {
      const queueName = pattern.includes('priority') ? 'chat-processing-priority' : 'chat-processing';
      console.log(`📋 Processing queue: ${queueName}`);
      
      // Use SCAN to find all keys matching the pattern (non-blocking)
      let cursor = 0;
      let keysFound = 0;
      let keysWithProgress = 0;
      let scanIterations = 0;
      const maxIterations = 10000; // Safety limit to prevent infinite loops
      
      console.log(`   Starting SCAN for pattern: ${pattern}`);
      
      do {
        try {
          scanIterations++;
          if (scanIterations % 10 === 0) {
            console.log(`   Scanning... (iteration ${scanIterations}, cursor: ${cursor}, keys found so far: ${keysFound})`);
          }
          
          const result = await client.scan(cursor, {
            MATCH: pattern,
            COUNT: 100
          });
          
          // Handle cursor - it can be a string or number
          const nextCursor = typeof result.cursor === 'string' ? parseInt(result.cursor) : result.cursor;
          cursor = nextCursor;
          const keys = result.keys || [];
          
          if (keys.length > 0) {
            console.log(`   Found ${keys.length} keys in this batch, processing...`);
          }
          
          for (const key of keys) {
            // Skip if already processed
            if (processedKeys.has(key)) continue;
            processedKeys.add(key);
            
            // Skip metadata keys (completed, failed, active, etc.)
            if (isMetadataKey(key)) {
              continue;
            }
            
            totalScanned++;
            keysFound++;
            
            try {
              // Check key type - only process hashes (job data)
              const keyType = await client.type(key);
              
              if (keyType !== 'hash') {
                continue; // Skip non-hash keys
              }
              
              // Check if progress exists
              const hasProgress = await client.hExists(key, 'progress');
              
              if (hasProgress) {
                keysWithProgress++;
                
                // Get progress to calculate size
                const progress = await client.hGet(key, 'progress');
                const progressSize = progress ? Buffer.byteLength(progress, 'utf8') : 0;
                
                // Get job state and finished time
                const state = await client.hGet(key, 'state') || 'unknown';
                const finishedOn = await client.hGet(key, 'finishedOn');
                
                // Only clean completed or failed jobs
                if (state === 'completed' || state === 'failed') {
                  const now = Date.now();
                  const finished = finishedOn ? parseInt(finishedOn) : 0;
                  const age = finished > 0 ? now - finished : 0;
                  
                  // Clean if older than 1 hour or if no finishedOn timestamp
                  if (age > 3600000 || !finishedOn) {
                    await client.hDel(key, 'progress');
                    totalCleaned++;
                    totalSizeFreed += progressSize;
                    
                    const jobId = key.split(':').pop();
                    const ageHours = finished > 0 ? (age / 3600000).toFixed(1) : 'unknown';
                    console.log(`   ✅ Cleaned ${jobId} (${(progressSize / 1024).toFixed(2)} KB, state: ${state}, age: ${ageHours}h)`);
                  }
                }
              }
            } catch (error) {
              // Skip keys that cause errors (might be deleted or wrong type)
              const errorMsg = error?.message || String(error);
              if (!errorMsg.includes('WRONGTYPE') && !errorMsg.includes('no such key')) {
                console.error(`   ⚠️ Error processing ${key}:`, errorMsg);
              }
            }
          }
          
          // Safety check to prevent infinite loops
          if (scanIterations >= maxIterations) {
            console.log(`   ⚠️ Reached max iterations (${maxIterations}), stopping scan`);
            break;
          }
          
        } catch (error) {
          console.error(`   ❌ Error during SCAN:`, error?.message || String(error));
          break;
        }
      } while (cursor !== 0);
      
      console.log(`   Scanned ${keysFound} job keys, found ${keysWithProgress} with progress`);
    }
  }
  
  console.log(`\n✅ Cleanup Summary:`);
  console.log(`   - Progress cleaned: ${totalCleaned}`);
  console.log(`   - Memory freed: ${(totalSizeFreed / 1024 / 1024).toFixed(2)} MB`);
  
  await client.quit();
}

cleanupProgressDirect().catch(console.error);