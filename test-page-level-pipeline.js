// test-page-level-pipeline.js - Test script for page-level OCR pipeline
require('dotenv').config();

const { enqueueIngest } = require('./dist/services/sqsService');
const { AppDataSource } = require('./dist/Database/config/database');

async function testPageLevelPipeline() {
  console.log('🧪 Testing Page-Level OCR Pipeline\n');
  
  try {
    // Initialize database
    console.log('📦 Initializing database...');
    await AppDataSource.initialize();
    console.log('✅ Database initialized\n');
    
    // Test 1: Enqueue a SPLIT_DOCUMENT message
    console.log('📤 Test 1: Enqueueing SPLIT_DOCUMENT message...');
    const testFile = {
      type: 'SPLIT_DOCUMENT',
      bucket: process.env.AWS_S3_BUCKET,
      key: 'test-files/sample-document.pdf', // Replace with actual test file
      itemId: 'test-item-123',
      tenantId: 'test-tenant',
      createdByUserId: 'test-user',
      contentType: 'application/pdf',
      requiresOCR: true,
      pagesPerChunk: 50,
      ocrJobs: '1',
      fileSizeBytes: 10485760 // 10MB
    };
    
    await enqueueIngest(testFile);
    console.log('✅ SPLIT_DOCUMENT message enqueued successfully\n');
    
    // Test 2: Enqueue a PROCESS_PAGE_CHUNK message
    console.log('📤 Test 2: Enqueueing PROCESS_PAGE_CHUNK message...');
    const testChunk = {
      type: 'PROCESS_PAGE_CHUNK',
      bucket: process.env.AWS_S3_BUCKET,
      key: 'test-files/sample-document.pdf',
      jobId: 'test-job-uuid-123',
      chunkIndex: 0,
      startPage: 1,
      endPage: 50,
      itemId: 'test-item-123',
      tenantId: 'test-tenant',
      createdByUserId: 'test-user',
      contentType: 'application/pdf',
      requiresOCR: true,
      ocrJobs: '1',
      totalChunks: 2,
      pagesPerChunk: 50
    };
    
    await enqueueIngest(testChunk);
    console.log('✅ PROCESS_PAGE_CHUNK message enqueued successfully\n');
    
    console.log('🎉 All tests passed!\n');
    console.log('📋 Next steps:');
    console.log('   1. Check SQS queue for messages');
    console.log('   2. Start worker: npm run dev:worker');
    console.log('   3. Monitor worker logs for processing');
    console.log('   4. Check database for DocumentProcessingJob records');
    console.log('   5. Verify chunks are indexed in OpenSearch\n');
    
  } catch (error) {
    console.error('❌ Test failed:', error);
    throw error;
  } finally {
    // Cleanup
    if (AppDataSource.isInitialized) {
      await AppDataSource.destroy();
      console.log('🧹 Database connection closed');
    }
  }
}

// Run tests
testPageLevelPipeline()
  .then(() => {
    console.log('✅ Test script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('❌ Test script failed:', error);
    process.exit(1);
  });

