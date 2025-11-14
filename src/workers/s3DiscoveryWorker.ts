/**
 * Background Discovery Worker
 * 
 * Continuously monitors S3 for new documents and enqueues them for processing.
 * Runs every 30 minutes (configurable via S3_DISCOVERY_INTERVAL_MINUTES).
 */

import 'reflect-metadata';
import { AppDataSource } from '../Database/config/database';
import { s3Client } from '../services/s3Service';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { upsertManifestEntry, enqueueBatchToSQS, claimBatchForProcessing } from '../services/s3DiscoveryService';
import { S3DocumentManifest } from '../Database/models/S3DocumentManifest';

const BUCKET = process.env.AWS_S3_BUCKET as string;
const DISCOVERY_INTERVAL_MINUTES = parseInt(process.env.S3_DISCOVERY_INTERVAL_MINUTES || '30', 10);
const DISCOVERY_INTERVAL_MS = DISCOVERY_INTERVAL_MINUTES * 60 * 1000;

export class S3DiscoveryWorker {
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;

  async start(): Promise<void> {
    if (this.running) {
      console.log('⚠️  S3 Discovery Worker is already running');
      return;
    }

    console.log('🚀 Starting S3 Discovery Worker...');
    console.log(`⏰ Discovery interval: ${DISCOVERY_INTERVAL_MINUTES} minutes`);
    console.log(`📦 Monitoring bucket: ${BUCKET}\n`);

    this.running = true;

    // Run immediately on start
    await this.discoverAndEnqueue();

    // Then run on interval
    this.intervalId = setInterval(async () => {
      if (this.running) {
        await this.discoverAndEnqueue();
      }
    }, DISCOVERY_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    console.log('🛑 Stopping S3 Discovery Worker...');
    this.running = false;

    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    console.log('✅ S3 Discovery Worker stopped');
  }

  private async discoverAndEnqueue(): Promise<void> {
    const startTime = Date.now();
    console.log(`\n🔍 [${new Date().toISOString()}] Starting discovery cycle...`);

    try {
      // List recent S3 objects (last 24 hours)
      const cutoffTime = new Date(Date.now() - 24 * 60 * 60 * 1000); // 24 hours ago
      const discovered: string[] = [];

      let continuationToken: string | undefined;
      let iterations = 0;
      const maxIterations = 100; // Limit to prevent long-running discovery

      do {
        const command = new ListObjectsV2Command({
          Bucket: BUCKET,
          MaxKeys: 1000,
          ContinuationToken: continuationToken
        });

        const response = await s3Client.send(command);
        const objects = response.Contents || [];

        for (const obj of objects) {
          if (!obj.Key || !obj.LastModified) continue;

          // Check if object was modified in last 24 hours
          if (obj.LastModified >= cutoffTime) {
            discovered.push(obj.Key);
          }
        }

        continuationToken = response.NextContinuationToken;
        iterations++;

        if (iterations >= maxIterations) {
          console.log(`⚠️  Reached iteration limit (${maxIterations}), stopping discovery`);
          break;
        }
      } while (continuationToken);

      console.log(`📊 Discovered ${discovered.length} potentially new objects`);

      if (discovered.length === 0) {
        console.log('✅ No new objects to process');
        return;
      }

      // Upsert to manifest (only new ones will be added as 'pending')
      let newCount = 0;
      for (const s3Key of discovered) {
        try {
          const existing = await AppDataSource.getRepository(S3DocumentManifest).findOne({
            where: { s3_key: s3Key }
          });

          if (!existing) {
            // New document - add to manifest as pending
            await upsertManifestEntry(s3Key, 'pending');
            newCount++;
          }
        } catch (error: any) {
          console.error(`❌ Error processing ${s3Key}:`, error.message);
        }
      }

      console.log(`📝 Added ${newCount} new documents to manifest`);

      // Enqueue pending documents
      if (newCount > 0) {
        const documents = await claimBatchForProcessing(100);
        if (documents.length > 0) {
          const result = await enqueueBatchToSQS(documents);
          console.log(`📤 Enqueued ${result.successful} documents to SQS`);
        }
      }

      const duration = ((Date.now() - startTime) / 1000).toFixed(2);
      console.log(`✅ Discovery cycle completed in ${duration}s`);

    } catch (error: any) {
      console.error('❌ Error in discovery cycle:', error);
    }
  }

  getHealthStatus(): { running: boolean; intervalMinutes: number; lastRun?: Date } {
    return {
      running: this.running,
      intervalMinutes: DISCOVERY_INTERVAL_MINUTES
    };
  }
}

export const s3DiscoveryWorker = new S3DiscoveryWorker();

