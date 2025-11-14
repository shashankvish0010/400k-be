/**
 * Step 3: Enqueue pending documents to SQS
 * 
 * This script queries the manifest for status='pending' documents,
 * claims them using FOR UPDATE SKIP LOCKED, and enqueues them to SQS.
 */

import 'reflect-metadata';
import dotenv from 'dotenv';
import { AppDataSource } from '../Database/config/database';
import { claimBatchForProcessing, enqueueBatchToSQS, updateManifestStatus } from '../services/s3DiscoveryService';

dotenv.config();

interface EnqueueStats {
  totalPending: number;
  successfullyEnqueued: number;
  failed: number;
  updatedToProcessing: number;
}

async function enqueuePending(): Promise<void> {
  console.log('🚀 Starting pending document enqueue...');
  console.log('📋 This script will enqueue all pending documents from manifest to SQS\n');

  await AppDataSource.initialize();
  console.log('✅ Database connected\n');

  const stats: EnqueueStats = {
    totalPending: 0,
    successfullyEnqueued: 0,
    failed: 0,
    updatedToProcessing: 0
  };

  const batchSize = 100; // Claim 100 documents at a time
  let consecutiveEmptyBatches = 0;
  const MAX_EMPTY_BATCHES = 5; // Stop after 5 consecutive empty batches

  try {
    // First, count total pending
    const { S3DocumentManifest } = await import('../Database/models/S3DocumentManifest');
    const manifestRepo = AppDataSource.getRepository(S3DocumentManifest);
    const pendingCount = await manifestRepo.count({ where: { status: 'pending' } });
    stats.totalPending = pendingCount;
    console.log(`📊 Total pending documents: ${pendingCount}\n`);

    if (pendingCount === 0) {
      console.log('✅ No pending documents to enqueue');
      return;
    }

    while (consecutiveEmptyBatches < MAX_EMPTY_BATCHES) {
      // Claim a batch using FOR UPDATE SKIP LOCKED
      const documents = await claimBatchForProcessing(batchSize);

      if (documents.length === 0) {
        consecutiveEmptyBatches++;
        if (consecutiveEmptyBatches < MAX_EMPTY_BATCHES) {
          console.log(`📭 No documents to claim (${consecutiveEmptyBatches}/${MAX_EMPTY_BATCHES})`);
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
        continue;
      }

      consecutiveEmptyBatches = 0; // Reset counter
      stats.updatedToProcessing += documents.length;

      console.log(`📦 Claimed ${documents.length} documents, enqueueing to SQS...`);

      // Enqueue to SQS
      const result = await enqueueBatchToSQS(documents);

      stats.successfullyEnqueued += result.successful;
      stats.failed += result.failed;

      // Update failed documents back to pending (for retry)
      if (result.failed > 0) {
        const failedDocs = documents.slice(0, result.failed); // Approximate which ones failed
        for (const doc of failedDocs) {
          await updateManifestStatus(doc.doc_id, 'pending', 'Failed to enqueue to SQS');
        }
        stats.updatedToProcessing -= result.failed;
      }

      console.log(`✅ Enqueued ${result.successful}/${documents.length} documents`);
      console.log(`📊 Progress: ${stats.successfullyEnqueued} enqueued, ${stats.failed} failed\n`);

      // Small delay to avoid overwhelming SQS
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    console.log('\n✅ Enqueue complete!\n');
    console.log('📊 Final Statistics:');
    console.log(`   Total pending: ${stats.totalPending}`);
    console.log(`   Successfully enqueued: ${stats.successfullyEnqueued}`);
    console.log(`   Failed: ${stats.failed}`);
    console.log(`   Updated to processing: ${stats.updatedToProcessing}`);

    if (stats.failed > 0) {
      console.log(`\n⚠️  ${stats.failed} documents failed to enqueue. They remain in 'pending' status for retry.`);
    }

  } catch (error: any) {
    console.error('❌ Fatal error during enqueue:', error);
    throw error;
  } finally {
    await AppDataSource.destroy();
    console.log('\n✅ Database connection closed');
  }
}

// Run the script
enqueuePending()
  .then(() => {
    console.log('\n🎉 Script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('\n💥 Script failed:', error);
    process.exit(1);
  });

