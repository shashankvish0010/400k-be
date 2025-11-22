/**
 * Step 1: Extract S3 keys from existing SQS messages
 * 
 * This script reads messages from SQS (without deleting them) to extract
 * S3 keys and seed the manifest table with status='processing' for documents
 * already queued.
 */

import 'reflect-metadata';
import dotenv from 'dotenv';
import { AppDataSource } from '../Database/config/database';
import { receiveIngest } from '../services/sqsService';
import { getS3ObjectMetadata, upsertManifestEntry } from '../services/s3DiscoveryService';
import { IngestMessageBody } from '../services/sqsService';
import logger from '../utils/logger';

dotenv.config();

interface ExtractionStats {
  totalMessagesRead: number;
  validSplitDocumentMessages: number;
  keysExtracted: number;
  manifestEntriesCreated: number;
  errors: number;
}

async function extractSqsKeys(): Promise<void> {
  logger.info('🚀 Starting SQS key extraction...');
  logger.info('📋 This script will read SQS messages (without deleting) to extract S3 keys');
  logger.info('⚠️  Messages will remain in the queue for workers to process\n');

  await AppDataSource.initialize();
  logger.info('✅ Database connected\n');

  const stats: ExtractionStats = {
    totalMessagesRead: 0,
    validSplitDocumentMessages: 0,
    keysExtracted: 0,
    manifestEntriesCreated: 0,
    errors: 0
  };

  let processedReceiptHandles = new Set<string>();
  let emptyReceives = 0;
  const MAX_EMPTY_RECEIVES = 10; // Stop after 10 consecutive empty receives

  try {
    while (emptyReceives < MAX_EMPTY_RECEIVES) {
      // Receive messages (max 10 per call)
      const messages = await receiveIngest(10, 5); // Wait up to 5 seconds

      if (messages.length === 0) {
        emptyReceives++;
        if (emptyReceives % 3 === 0) {
          logger.info(`📭 No messages received (${emptyReceives}/${MAX_EMPTY_RECEIVES} empty receives)`);
        }
        continue;
      }

      emptyReceives = 0; // Reset counter
      stats.totalMessagesRead += messages.length;

      // Process each message
      for (const message of messages) {
        if (!message.Body || !message.ReceiptHandle) {
          continue;
        }

        try {
          const body: IngestMessageBody = JSON.parse(message.Body);

          // Only process SPLIT_DOCUMENT messages
          if (body.type !== 'SPLIT_DOCUMENT') {
            continue;
          }

          stats.validSplitDocumentMessages++;
          const s3Key = body.key;

          if (!s3Key) {
            logger.warn('⚠️  Message missing s3 key:', message.MessageId);
            continue;
          }

          // Skip if we've already processed this receipt handle
          if (processedReceiptHandles.has(message.ReceiptHandle)) {
            continue;
          }

          // Get S3 metadata
          logger.info(`📄 Processing: ${s3Key}`);
          const metadata = await getS3ObjectMetadata(s3Key);

          // Upsert to manifest with status='processing' (already queued)
          await upsertManifestEntry(s3Key, 'processing', {
            etag: metadata.etag,
            size: metadata.size,
            contentType: metadata.contentType || body.contentType || undefined,
            versionId: metadata.versionId
          });

          stats.keysExtracted++;
          stats.manifestEntriesCreated++;
          processedReceiptHandles.add(message.ReceiptHandle);

          // Log progress every 100 keys
          if (stats.keysExtracted % 100 === 0) {
            logger.info(`📊 Progress: ${stats.keysExtracted} keys extracted, ${stats.manifestEntriesCreated} manifest entries created`);
          }
        } catch (error: any) {
          logger.error(`❌ Error processing message ${message.MessageId}:`, error.message);
          stats.errors++;
        }
      }

      // Small delay to avoid overwhelming the queue
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    logger.info('\n✅ Extraction complete!\n');
    logger.info('📊 Final Statistics:');
    logger.info(`   Total messages read: ${stats.totalMessagesRead}`);
    logger.info(`   Valid SPLIT_DOCUMENT messages: ${stats.validSplitDocumentMessages}`);
    logger.info(`   Keys extracted: ${stats.keysExtracted}`);
    logger.info(`   Manifest entries created: ${stats.manifestEntriesCreated}`);
    logger.info(`   Errors: ${stats.errors}`);

    if (stats.keysExtracted === 0) {
      logger.info('\n⚠️  No keys were extracted. This could mean:');
      logger.info('   - Queue is empty');
      logger.info('   - Messages are not SPLIT_DOCUMENT type');
      logger.info('   - All messages were already processed');
    }

  } catch (error: any) {
    logger.error('❌ Fatal error during extraction:', error);
    throw error;
  } finally {
    await AppDataSource.destroy();
    logger.info('\n✅ Database connection closed');
  }
}

// Run the script
extractSqsKeys()
  .then(() => {
    logger.info('\n🎉 Script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    logger.error('\n💥 Script failed:', error);
    process.exit(1);
  });

