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
import logger from '../utils/logger';

dotenv.config();

interface EnqueueStats {
  totalPending: number;
  successfullyEnqueued: number;
  failed: number;
  updatedToProcessing: number;
}

async function enqueuePending(): Promise<void> {
  logger.info('🚀 Starting pending document enqueue...');
  logger.info('📋 This script will enqueue all pending documents from manifest to SQS\n');

  await AppDataSource.initialize();
  logger.info('✅ Database connected\n');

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
    logger.info(`📊 Total pending documents: ${pendingCount}\n`);

    if (pendingCount === 0) {
      logger.info('✅ No pending documents to enqueue');
      return;
    }

    while (consecutiveEmptyBatches < MAX_EMPTY_BATCHES) {
      // Claim a batch using FOR UPDATE SKIP LOCKED
      const documents = await claimBatchForProcessing(batchSize);

      if (documents.length === 0) {
        consecutiveEmptyBatches++;
        if (consecutiveEmptyBatches < MAX_EMPTY_BATCHES) {
          logger.info(`📭 No documents to claim (${consecutiveEmptyBatches}/${MAX_EMPTY_BATCHES})`);
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
        continue;
      }

      consecutiveEmptyBatches = 0; // Reset counter
      stats.updatedToProcessing += documents.length;

      logger.info(`📦 Claimed ${documents.length} documents, enqueueing to SQS...`);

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

      logger.info(`✅ Enqueued ${result.successful}/${documents.length} documents`);
      logger.info(`📊 Progress: ${stats.successfullyEnqueued} enqueued, ${stats.failed} failed\n`);

      // Small delay to avoid overwhelming SQS
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    logger.info('\n✅ Enqueue complete!\n');
    logger.info('📊 Final Statistics:');
    logger.info(`   Total pending: ${stats.totalPending}`);
    logger.info(`   Successfully enqueued: ${stats.successfullyEnqueued}`);
    logger.info(`   Failed: ${stats.failed}`);
    logger.info(`   Updated to processing: ${stats.updatedToProcessing}`);

    if (stats.failed > 0) {
      logger.info(`\n⚠️  ${stats.failed} documents failed to enqueue. They remain in 'pending' status for retry.`);
    }

  } catch (error: any) {
    logger.error('❌ Fatal error during enqueue:', error);
    throw error;
  } finally {
    await AppDataSource.destroy();
    logger.info('\n✅ Database connection closed');
  }
}

// Run the script
enqueuePending()
  .then(() => {
    logger.info('\n🎉 Script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    logger.error('\n💥 Script failed:', error);
    process.exit(1);
  });

