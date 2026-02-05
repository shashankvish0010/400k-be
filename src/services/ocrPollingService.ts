import { ocrJobTracker, JobInfo } from './ocrJobTracker';
import { getJobResult } from './ocrApiService';
import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import fs from 'node:fs/promises';
import logger from '../utils/logger';
import { jobStatusService, JobStage } from './jobStatusService';

const POLL_INTERVAL_MS = parseInt(process.env.OCR_POLL_INTERVAL_MS || '10000');
const MAX_POLL_ATTEMPTS = 60; // 10 minutes max (60 * 10s)

interface PollingResult {
  jobId: string;
  success: boolean;
  text?: string;
  error?: string;
}

// Store polling results for jobs that complete
const pollingResults: Map<string, PollingResult> = new Map();

/**
 * Update our Redis job status based on AizenOCR status
 */
async function updateOurJobStatus(ourJobId: string, aizenStatus: string): Promise<void> {
  try {
    let percentage: number;

    switch (aizenStatus) {
      case 'queued':
        percentage = 50; // Just started OCR
        break;
      case 'processing':
      case 'started':
        percentage = 60; // OCR in progress
        break;
      case 'completed':
      case 'success':
        percentage = 70; // OCR done, ready for indexing
        break;
      default:
        return; // Don't update for unknown status
    }

    await jobStatusService.updateJobStatus(ourJobId, JobStage.OCR_PROCESSING, percentage);
    logger.info(`📊 Updated job ${ourJobId} to ${percentage}% (AizenOCR status: ${aizenStatus})`);
  } catch (error: any) {
    logger.warn(`⚠️ Failed to update job status for ${ourJobId}:`, error.message);
  }
}

/**
 * Poll a single job for result
 */
async function pollSingleJob(job: JobInfo): Promise<PollingResult | null> {
  const { jobId, type, startedAt, ourJobId } = job;

  // Check if job has been running too long
  const elapsed = Date.now() - startedAt.getTime();
  const maxElapsed = MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS;

  if (elapsed > maxElapsed) {
    logger.warn(`⏱️ Job ${jobId} has been running for ${Math.round(elapsed / 1000)}s, marking as timeout`);

    // Update our job to failed if linked
    if (ourJobId) {
      await jobStatusService.updateJobStatus(
        ourJobId,
        JobStage.FAILED,
        0,
        `Job timeout after ${Math.round(maxElapsed / 1000)}s`
      ).catch(err => logger.warn(`⚠️ Failed to update job status:`, err.message));
    }

    return {
      jobId,
      success: false,
      error: `Job timeout after ${Math.round(maxElapsed / 1000)}s`,
    };
  }

  try {
    const result = await getJobResult(jobId, type === 'image' ? 'ocr' : 'pdf');

    // Update our job status based on AizenOCR status
    if (ourJobId && result.status) {
      await updateOurJobStatus(ourJobId, result.status);
    }

    if (result.status === 'completed') {
      let extractedText = '';

      if (type === 'image' && 'text' in result) {
        extractedText = result.text;
      } else if (type === 'pdf' && 'pages' in result) {
        // Extract text from all pages
        extractedText = result.pages
          .sort((a, b) => a.page_number - b.page_number)
          .map(page => page.text)
          .join('\n\n');

        // Fallback to full_text if pages are empty
        if (!extractedText && result.full_text) {
          extractedText = result.full_text;
        }
      }

      return {
        jobId,
        success: true,
        text: extractedText,
      };
    }

    // Still processing
    return null;
  } catch (error: any) {
    logger.error(`❌ Error polling job ${jobId}:`, error.message);

    // Update our job to failed if linked
    if (ourJobId) {
      await jobStatusService.updateJobStatus(
        ourJobId,
        JobStage.FAILED,
        0,
        error.message || 'OCR processing failed'
      ).catch(err => logger.warn(`⚠️ Failed to update job status:`, err.message));
    }

    return {
      jobId,
      success: false,
      error: error.message || 'Unknown error',
    };
  }
}

/**
 * Poll all active jobs
 */
async function pollAllJobs(): Promise<void> {
  const activeJobs = ocrJobTracker.getActiveJobs();

  if (activeJobs.length === 0) {
    return;
  }

  logger.info(`🔄 Polling ${activeJobs.length} active OCR jobs...`);

  const pollPromises = activeJobs.map(job => pollSingleJob(job));
  const results = await Promise.all(pollPromises);

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const job = activeJobs[i];

    if (result === null) {
      // Still processing, continue polling
      continue;
    }

    // Job completed or failed
    pollingResults.set(job.jobId, result);

    // Clean up file
    await ocrJobTracker.cleanupJobFile(job.jobId);

    // Remove from tracker
    ocrJobTracker.removeJob(job.jobId);

    if (result.success) {
      logger.info(`✅ Job ${job.jobId} completed successfully (${result.text?.length || 0} chars extracted)`);
    } else {
      logger.error(`❌ Job ${job.jobId} failed: ${result.error}`);

      // Update UploadItem if itemId can be derived from s3Key
      // Note: This might need to be handled differently based on your data model
      // For now, we'll just log the error
    }
  }
}

/**
 * Get polling result for a job (if available)
 */
export function getPollingResult(jobId: string): PollingResult | undefined {
  return pollingResults.get(jobId);
}

/**
 * Remove polling result (after it's been consumed)
 */
export function removePollingResult(jobId: string): void {
  pollingResults.delete(jobId);
}

/**
 * Start polling service
 */
export function startPollingService(): void {
  logger.info(`🚀 Starting OCR polling service (interval: ${POLL_INTERVAL_MS}ms)`);

  const pollInterval = setInterval(async () => {
    try {
      await pollAllJobs();
    } catch (error: any) {
      logger.error('❌ Error in polling service:', error);
    }
  }, POLL_INTERVAL_MS);

  // Store interval ID for cleanup if needed
  (global as any).ocrPollingInterval = pollInterval;
}

/**
 * Stop polling service
 */
export function stopPollingService(): void {
  if ((global as any).ocrPollingInterval) {
    clearInterval((global as any).ocrPollingInterval);
    (global as any).ocrPollingInterval = null;
    logger.info('🛑 Stopped OCR polling service');
  }
}

