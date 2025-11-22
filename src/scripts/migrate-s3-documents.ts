/**
 * Step 2: Seed manifest from S3 bucket
 * 
 * This script lists all objects in S3 and seeds the manifest table.
 * It skips documents that already exist in manifest (from Step 1).
 */

import 'reflect-metadata';
import dotenv from 'dotenv';
import { AppDataSource } from '../Database/config/database';
import { s3Client } from '../services/s3Service';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { bulkInsertManifestEntries } from '../services/s3DiscoveryService';
import fs from 'fs/promises';
import path from 'path';
import logger from '../utils/logger';

dotenv.config();

const BUCKET = process.env.AWS_S3_BUCKET as string;
const PROGRESS_FILE = path.join(process.cwd(), 'migration-progress.json');

interface MigrationStats {
  totalS3ObjectsScanned: number;
  alreadyInManifest: number;
  newlyAddedToManifest: number;
  errors: number;
}

interface ProgressState {
  continuationToken?: string;
  lastProcessedKey?: string;
  stats: MigrationStats;
}

async function loadProgress(): Promise<ProgressState | null> {
  try {
    const data = await fs.readFile(PROGRESS_FILE, 'utf-8');
    return JSON.parse(data);
  } catch {
    return null;
  }
}

async function saveProgress(state: ProgressState): Promise<void> {
  await fs.writeFile(PROGRESS_FILE, JSON.stringify(state, null, 2));
}

async function migrateS3Documents(prefix?: string, startAfter?: string): Promise<void> {
  logger.info('🚀 Starting S3 document migration...');
  logger.info(`📦 Bucket: ${BUCKET}`);
  if (prefix) logger.info(`📁 Prefix: ${prefix}`);
  if (startAfter) logger.info(`📍 Start after: ${startAfter}`);
  logger.info('');

  await AppDataSource.initialize();
  logger.info('✅ Database connected\n');

  // Load previous progress if exists
  const previousProgress = await loadProgress();
  const stats: MigrationStats = previousProgress?.stats || {
    totalS3ObjectsScanned: 0,
    alreadyInManifest: 0,
    newlyAddedToManifest: 0,
    errors: 0
  };

  let continuationToken: string | undefined = previousProgress?.continuationToken;
  let startAfterKey = startAfter || previousProgress?.lastProcessedKey;
  const batchSize = 1000; // Batch size for bulk insert
  let currentBatch: Array<{
    s3Key: string;
    etag?: string | null;
    size?: number | null;
    contentType?: string | null;
    versionId?: string | null;
    status?: 'pending';
  }> = [];

  try {
    do {
      try {
        const command = new ListObjectsV2Command({
          Bucket: BUCKET,
          Prefix: prefix,
          MaxKeys: 1000,
          ContinuationToken: continuationToken,
          StartAfter: startAfterKey
        });

        const response = await s3Client.send(command);
        const objects = response.Contents || [];

        if (objects.length === 0) {
          logger.info('📭 No more objects to process');
          break;
        }

        stats.totalS3ObjectsScanned += objects.length;

        // Add to batch
        for (const obj of objects) {
          if (!obj.Key) continue;

          currentBatch.push({
            s3Key: obj.Key,
            etag: obj.ETag ? obj.ETag.replace(/"/g, '') : null,
            size: obj.Size || null,
            contentType: undefined, // Will be fetched if needed
            versionId: (obj as any).VersionId || null,
            status: 'pending'
          });
        }

        // Bulk insert when batch is full
        if (currentBatch.length >= batchSize) {
          const inserted = await bulkInsertManifestEntries(currentBatch, batchSize);
          stats.newlyAddedToManifest += inserted;
          stats.alreadyInManifest += (currentBatch.length - inserted);
          
          logger.info(`📊 Progress: ${stats.totalS3ObjectsScanned} scanned, ${stats.newlyAddedToManifest} new, ${stats.alreadyInManifest} existing`);
          
          currentBatch = [];
        }

        continuationToken = response.NextContinuationToken;
        startAfterKey = undefined; // Only use on first call

        // Save progress
        await saveProgress({
          continuationToken,
          lastProcessedKey: objects[objects.length - 1]?.Key,
          stats
        });

        // Log progress every 1000 objects
        if (stats.totalS3ObjectsScanned % 1000 === 0) {
          logger.info(`📊 Progress: ${stats.totalS3ObjectsScanned} objects scanned`);
        }

      } catch (error: any) {
        logger.error('❌ Error listing S3 objects:', error.message);
        stats.errors++;
        
        // Retry after delay
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    } while (continuationToken);

    // Insert remaining batch
    if (currentBatch.length > 0) {
      const inserted = await bulkInsertManifestEntries(currentBatch, batchSize);
      stats.newlyAddedToManifest += inserted;
      stats.alreadyInManifest += (currentBatch.length - inserted);
    }

    logger.info('\n✅ Migration complete!\n');
    logger.info('📊 Final Statistics:');
    logger.info(`   Total S3 objects scanned: ${stats.totalS3ObjectsScanned}`);
    logger.info(`   Already in manifest: ${stats.alreadyInManifest}`);
    logger.info(`   Newly added to manifest: ${stats.newlyAddedToManifest}`);
    logger.info(`   Errors: ${stats.errors}`);

    // Clean up progress file
    try {
      await fs.unlink(PROGRESS_FILE);
      logger.info('\n🗑️  Progress file cleaned up');
    } catch {
      // Ignore if file doesn't exist
    }

  } catch (error: any) {
    logger.error('❌ Fatal error during migration:', error);
    throw error;
  } finally {
    await AppDataSource.destroy();
    logger.info('\n✅ Database connection closed');
  }
}

// Parse command line arguments
const args = process.argv.slice(2);
let prefix: string | undefined;
let startAfter: string | undefined;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--prefix' && args[i + 1]) {
    prefix = args[i + 1];
    i++;
  } else if (args[i] === '--start-after' && args[i + 1]) {
    startAfter = args[i + 1];
    i++;
  }
}

// Run the script
migrateS3Documents(prefix, startAfter)
  .then(() => {
    logger.info('\n🎉 Script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    logger.error('\n💥 Script failed:', error);
    process.exit(1);
  });

