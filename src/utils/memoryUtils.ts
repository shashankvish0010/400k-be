// Memory management utilities for Heroku deployment
export function logMemoryUsage(context: string): void {
  if (typeof process !== 'undefined' && process.memoryUsage) {
    const memUsage = process.memoryUsage();
    console.log(`📊 Memory usage ${context}:`, {
      heapUsed: `${Math.round(memUsage.heapUsed / 1024 / 1024)}MB`,
      heapTotal: `${Math.round(memUsage.heapTotal / 1024 / 1024)}MB`,
      external: `${Math.round(memUsage.external / 1024 / 1024)}MB`,
      rss: `${Math.round(memUsage.rss / 1024 / 1024)}MB`
    });
  }
}

export function forceGarbageCollection(): void {
  // Try to force garbage collection if available
  if (typeof global !== 'undefined' && global.gc) {
    try {
      global.gc();
      console.log('🗑️ Forced garbage collection');
    } catch (error) {
      console.log('⚠️ Garbage collection not available');
    }
  } else {
    console.log('⚠️ Garbage collection not available (--expose-gc not enabled)');
  }
}

export function checkMemoryThreshold(thresholdMB: number = 400): boolean {
  if (typeof process !== 'undefined' && process.memoryUsage) {
    const memUsage = process.memoryUsage();
    const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);
    const rssMB = Math.round(memUsage.rss / 1024 / 1024);
    
    if (rssMB > thresholdMB) {
      console.warn(`⚠️ Memory usage high: ${rssMB}MB (threshold: ${thresholdMB}MB)`);
      return true;
    }
  }
  return false;
}

export function optimizeMemory(): void {
  // Log current memory usage
  logMemoryUsage('before optimization');
  
  // Try to force garbage collection
  forceGarbageCollection();
  
  // Log memory usage after optimization
  logMemoryUsage('after optimization');
  
  // Check if we're approaching memory limits
  checkMemoryThreshold(400);
}
