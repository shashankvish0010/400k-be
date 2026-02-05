import fs from 'node:fs/promises';
import path from 'node:path';
import logger from '../utils/logger';

export interface JobInfo {
  jobId: string;
  ourJobId?: string; // Our Redis job ID for status tracking
  filePath: string;
  type: 'image' | 'pdf';
  startedAt: Date;
  s3Key: string;
  fileSizeBytes: number;
}

class OCRJobTracker {
  private jobs: Map<string, JobInfo> = new Map();

  /**
   * Add a new OCR job to tracking
   */
  addJob(jobId: string, filePath: string, type: 'image' | 'pdf', s3Key: string, fileSizeBytes: number, ourJobId?: string): void {
    this.jobs.set(jobId, {
      jobId,
      ourJobId,
      filePath,
      type,
      startedAt: new Date(),
      s3Key,
      fileSizeBytes,
    });
    logger.info(`📝 Added OCR job to tracker: ${jobId} (${type}, ${Math.round(fileSizeBytes / 1024 / 1024)}MB)${ourJobId ? ` linked to job ${ourJobId}` : ''}`);
  }

  /**
   * Remove a job from tracking
   */
  removeJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job) {
      this.jobs.delete(jobId);
      logger.info(`🗑️ Removed OCR job from tracker: ${jobId}`);
    }
  }

  /**
   * Get all active jobs
   */
  getActiveJobs(): JobInfo[] {
    return Array.from(this.jobs.values());
  }

  /**
   * Get count of active jobs
   */
  getJobCount(): number {
    return this.jobs.size;
  }

  /**
   * Get total disk usage in bytes for all active jobs
   */
  getTotalDiskUsage(): number {
    let total = 0;
    for (const job of this.jobs.values()) {
      total += job.fileSizeBytes;
    }
    return total;
  }

  /**
   * Get job info by job ID
   */
  getJob(jobId: string): JobInfo | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * Check if we can add a new job based on limits
   */
  canAddJob(fileSizeBytes: number, maxConcurrent: number, maxDiskUsageMB: number): boolean {
    if (this.jobs.size >= maxConcurrent) {
      logger.info(`⚠️ Cannot add job: max concurrent jobs (${maxConcurrent}) reached`);
      return false;
    }

    const currentUsage = this.getTotalDiskUsage();
    const maxDiskUsageBytes = maxDiskUsageMB * 1024 * 1024;
    const newTotal = currentUsage + fileSizeBytes;

    if (newTotal > maxDiskUsageBytes) {
      logger.info(`⚠️ Cannot add job: disk usage limit (${maxDiskUsageMB}MB) would be exceeded`);
      logger.info(`   Current: ${Math.round(currentUsage / 1024 / 1024)}MB, New file: ${Math.round(fileSizeBytes / 1024 / 1024)}MB, Total would be: ${Math.round(newTotal / 1024 / 1024)}MB`);
      return false;
    }

    return true;
  }

  /**
   * Clean up file for a job (if it still exists)
   */
  async cleanupJobFile(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job && job.filePath) {
      try {
        await fs.access(job.filePath);
        await fs.unlink(job.filePath);
        logger.info(`🗑️ Cleaned up file for job ${jobId}: ${job.filePath}`);
      } catch (error: any) {
        // File doesn't exist or already deleted, that's fine
        if (error.code !== 'ENOENT') {
          logger.warn(`⚠️ Could not cleanup file for job ${jobId}: ${error.message}`);
        }
      }
    }
  }

  /**
   * Clean up all job files (for shutdown)
   */
  async cleanupAllFiles(): Promise<void> {
    const jobs = Array.from(this.jobs.values());
    for (const job of jobs) {
      await this.cleanupJobFile(job.jobId);
    }
  }
}

// Singleton instance
export const ocrJobTracker = new OCRJobTracker();

