import Redis from 'ioredis';
import { getBullMQConnection } from './redisConnectionFactory';
import logger from '../utils/logger';
import { v4 as uuidv4 } from 'uuid';

// Job processing stages with their corresponding percentages
export enum JobStage {
    S3_UPLOAD = 's3_upload',           // 0-25%
    QUEUED = 'queued',                 // 25%
    OCR_PROCESSING = 'ocr_processing', // 25-75%
    INDEXING = 'indexing',             // 75-95%
    COMPLETED = 'completed',           // 100%
    FAILED = 'failed'                  // N/A
}

export enum JobStatus {
    PENDING = 'pending',
    PROCESSING = 'processing',
    COMPLETED = 'completed',
    FAILED = 'failed'
}

export interface JobMetadata {
    jobId: string;
    objectKey: string;
    fileName: string;
    status: JobStatus;
    stage: JobStage;
    percentage: number;
    tenantId: string;
    userId?: string;
    createdAt: number;
    updatedAt: number;
    error?: string;
    fileSize?: number;
    contentType?: string;
}

export class JobStatusService {
    private redis: Redis;
    private readonly JOB_TTL = 24 * 60 * 60; // 24 hours in seconds
    private readonly COMPLETED_JOB_TTL = 60 * 60; // 1 hour for completed jobs
    private readonly JOB_SET_TTL = 7 * 24 * 60 * 60; // 7 days for job sets (longer retention)

    constructor() {
        const connectionOptions = getBullMQConnection();
        this.redis = new Redis(connectionOptions as any);

        this.redis.on('error', (err) => {
            logger.error('❌ JobStatusService Redis error:', err);
        });

        this.redis.on('connect', () => {
            logger.info('✅ JobStatusService Redis connected');
        });
    }

    /**
     * Create a new job with initial status
     */
    async createJob(params: {
        objectKey: string;
        fileName: string;
        tenantId: string;
        userId?: string;
        fileSize?: number;
        contentType?: string;
    }): Promise<string> {
        const jobId = uuidv4();
        const now = Date.now();

        const metadata: JobMetadata = {
            jobId,
            objectKey: params.objectKey,
            fileName: params.fileName,
            status: JobStatus.PENDING,
            stage: JobStage.S3_UPLOAD,
            percentage: 0,
            tenantId: params.tenantId,
            userId: params.userId,
            createdAt: now,
            updatedAt: now,
            fileSize: params.fileSize,
            contentType: params.contentType
        };

        await this.setJobMetadata(jobId, metadata);
        await this.addJobToTenantSet(params.tenantId, jobId);
        if (params.userId) {
            await this.addJobToUserSet(params.userId, jobId);
        }

        logger.info(`📝 Created job ${jobId} for file ${params.fileName}`);
        return jobId;
    }

    /**
     * Update job status and stage
     */
    async updateJobStatus(
        jobId: string,
        stage: JobStage,
        percentage?: number,
        error?: string
    ): Promise<void> {
        const metadata = await this.getJobMetadata(jobId);
        if (!metadata) {
            logger.warn(`⚠️ Job ${jobId} not found, cannot update status`);
            return;
        }

        // Determine status based on stage
        let status: JobStatus;
        switch (stage) {
            case JobStage.COMPLETED:
                status = JobStatus.COMPLETED;
                break;
            case JobStage.FAILED:
                status = JobStatus.FAILED;
                break;
            case JobStage.S3_UPLOAD:
            case JobStage.QUEUED:
                status = JobStatus.PENDING;
                break;
            default:
                status = JobStatus.PROCESSING;
        }

        // Calculate percentage based on stage if not provided
        let finalPercentage = percentage;
        if (finalPercentage === undefined) {
            finalPercentage = this.calculatePercentage(stage);
        }

        metadata.status = status;
        metadata.stage = stage;
        metadata.percentage = finalPercentage;
        metadata.updatedAt = Date.now();
        if (error) {
            metadata.error = error;
        }

        await this.setJobMetadata(jobId, metadata);

        // If completed or failed, set shorter TTL
        if (status === JobStatus.COMPLETED || status === JobStatus.FAILED) {
            await this.redis.expire(`job:${jobId}`, this.COMPLETED_JOB_TTL);
        }

        logger.info(`📊 Updated job ${jobId}: ${stage} (${finalPercentage}%)`);
    }

    /**
     * Get job metadata
     */
    async getJobMetadata(jobId: string): Promise<JobMetadata | null> {
        const data = await this.redis.get(`job:${jobId}`);
        if (!data) {
            return null;
        }
        return JSON.parse(data);
    }

    /**
     * Get all active jobs for a tenant
     */
    async getActiveTenantJobs(tenantId: string): Promise<JobMetadata[]> {
        const jobIds = await this.redis.smembers(`tenant:${tenantId}:jobs`);
        const jobs: JobMetadata[] = [];

        for (const jobId of jobIds) {
            const metadata = await this.getJobMetadata(jobId);
            if (metadata) {
                // Include jobs that are not completed/failed, or completed within last hour
                const isActive =
                    metadata.status !== JobStatus.COMPLETED &&
                    metadata.status !== JobStatus.FAILED;
                const isRecentlyCompleted =
                    (metadata.status === JobStatus.COMPLETED || metadata.status === JobStatus.FAILED) &&
                    (Date.now() - metadata.updatedAt < this.COMPLETED_JOB_TTL * 1000);

                if (isActive || isRecentlyCompleted) {
                    jobs.push(metadata);
                }
            } else {
                // Clean up stale job ID from set
                await this.redis.srem(`tenant:${tenantId}:jobs`, jobId);
            }
        }

        return jobs;
    }

    /**
     * Get all active jobs for a user
     */
    async getActiveUserJobs(userId: string): Promise<JobMetadata[]> {
        const jobIds = await this.redis.smembers(`user:${userId}:jobs`);
        const jobs: JobMetadata[] = [];

        for (const jobId of jobIds) {
            const metadata = await this.getJobMetadata(jobId);
            if (metadata) {
                // Include jobs that are not completed/failed, or completed within last hour
                const isActive =
                    metadata.status !== JobStatus.COMPLETED &&
                    metadata.status !== JobStatus.FAILED;
                const isRecentlyCompleted =
                    (metadata.status === JobStatus.COMPLETED || metadata.status === JobStatus.FAILED) &&
                    (Date.now() - metadata.updatedAt < this.COMPLETED_JOB_TTL * 1000);

                if (isActive || isRecentlyCompleted) {
                    jobs.push(metadata);
                }
            } else {
                // Clean up stale job ID from set
                await this.redis.srem(`user:${userId}:jobs`, jobId);
            }
        }

        return jobs;
    }

    /**
     * Delete a job (cleanup)
     */
    async deleteJob(jobId: string): Promise<void> {
        const metadata = await this.getJobMetadata(jobId);
        if (metadata) {
            await this.redis.del(`job:${jobId}`);
            await this.redis.srem(`tenant:${metadata.tenantId}:jobs`, jobId);
            if (metadata.userId) {
                await this.redis.srem(`user:${metadata.userId}:jobs`, jobId);
            }
            logger.info(`🗑️ Deleted job ${jobId}`);
        }
    }

    /**
     * Private helper: Set job metadata with TTL
     */
    private async setJobMetadata(jobId: string, metadata: JobMetadata): Promise<void> {
        await this.redis.setex(
            `job:${jobId}`,
            this.JOB_TTL,
            JSON.stringify(metadata)
        );
    }

    /**
     * Private helper: Add job to tenant set
     */
    private async addJobToTenantSet(tenantId: string, jobId: string): Promise<void> {
        await this.redis.sadd(`tenant:${tenantId}:jobs`, jobId);
        // Set TTL on the set itself (7 days - longer than individual jobs)
        // This ensures the set doesn't grow indefinitely while keeping recent job references
        await this.redis.expire(`tenant:${tenantId}:jobs`, this.JOB_SET_TTL);
    }

    /**
     * Private helper: Add job to user set
     */
    private async addJobToUserSet(userId: string, jobId: string): Promise<void> {
        await this.redis.sadd(`user:${userId}:jobs`, jobId);
        // Set TTL on the set itself (7 days - longer than individual jobs)
        // This ensures the set doesn't grow indefinitely while keeping recent job references
        await this.redis.expire(`user:${userId}:jobs`, this.JOB_SET_TTL);
    }

    /**
     * Private helper: Calculate percentage based on stage
     */
    private calculatePercentage(stage: JobStage): number {
        switch (stage) {
            case JobStage.S3_UPLOAD:
                return 0;
            case JobStage.QUEUED:
                return 25;
            case JobStage.OCR_PROCESSING:
                return 50;
            case JobStage.INDEXING:
                return 75;
            case JobStage.COMPLETED:
                return 100;
            case JobStage.FAILED:
                return 0;
            default:
                return 0;
        }
    }

    /**
     * Close Redis connection (for graceful shutdown)
     */
    async close(): Promise<void> {
        await this.redis.quit();
        logger.info('✅ JobStatusService Redis connection closed');
    }
}

// Export singleton instance
export const jobStatusService = new JobStatusService();
