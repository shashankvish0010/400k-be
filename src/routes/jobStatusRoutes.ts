import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import { jobStatusService } from '../services/jobStatusService';
import logger from '../utils/logger';

const router = Router();

interface AuthenticatedRequest extends Request {
    user?: {
        tenantId?: string;
        userId?: string;
    };
    tenantId?: string;
    userId?: string;
}

/**
 * GET /api/v1/jobs/:jobId/status
 * Poll the status of a specific job
 */
router.get('/:jobId/status', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { jobId } = req.params;
        const tenantId = req.user?.tenantId;

        if (!jobId) {
            return res.status(400).json({
                success: false,
                message: 'jobId is required'
            });
        }

        // Get job metadata
        const job = await jobStatusService.getJobMetadata(jobId);

        if (!job) {
            return res.status(404).json({
                success: false,
                message: 'Job not found or expired'
            });
        }

        // Verify tenant access
        if (tenantId && job.tenantId !== tenantId) {
            logger.warn(`⚠️ Unauthorized access attempt to job ${jobId} by tenant ${tenantId}`);
            return res.status(403).json({
                success: false,
                message: 'Access denied'
            });
        }

        logger.info(`📊 Job status polled: ${jobId} - ${job.stage} (${job.percentage}%)`);

        return res.json({
            success: true,
            data: {
                jobId: job.jobId,
                objectKey: job.objectKey,
                fileName: job.fileName,
                status: job.status,
                stage: job.stage,
                percentage: job.percentage,
                error: job.error,
                createdAt: job.createdAt,
                updatedAt: job.updatedAt,
                fileSize: job.fileSize,
                contentType: job.contentType
            }
        });

    } catch (error: any) {
        logger.error('❌ Error polling job status:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to get job status',
            error: error.message
        });
    }
});

/**
 * GET /api/v1/jobs/active
 * Get all active jobs for the current user/tenant
 * Returns jobs that are in progress or completed within the last hour
 */
router.get('/active', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        // Default to 'default' tenant if not provided (for apps without multi-tenancy)
        const tenantId = req.user?.tenantId || 'default';
        const userId = req.user?.userId;

        // Get active jobs for tenant
        let jobs = await jobStatusService.getActiveTenantJobs(tenantId);

        // If userId is provided, filter by user
        if (userId) {
            jobs = jobs.filter(job => job.userId === userId);
        }

        // Sort by creation time (newest first)
        jobs.sort((a, b) => b.createdAt - a.createdAt);

        logger.info(`📋 Retrieved ${jobs.length} active jobs for tenant ${tenantId}`);

        return res.json({
            success: true,
            data: {
                jobs: jobs.map(job => ({
                    jobId: job.jobId,
                    objectKey: job.objectKey,
                    fileName: job.fileName,
                    status: job.status,
                    stage: job.stage,
                    percentage: job.percentage,
                    error: job.error,
                    createdAt: job.createdAt,
                    updatedAt: job.updatedAt,
                    fileSize: job.fileSize,
                    contentType: job.contentType
                })),
                count: jobs.length
            }
        });

    } catch (error: any) {
        logger.error('❌ Error getting active jobs:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to get active jobs',
            error: error.message
        });
    }
});

/**
 * DELETE /api/v1/jobs/:jobId
 * Manually delete a job (cleanup)
 * Only for completed or failed jobs
 */
router.delete('/:jobId', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const { jobId } = req.params;
        const tenantId = req.user?.tenantId;

        if (!jobId) {
            return res.status(400).json({
                success: false,
                message: 'jobId is required'
            });
        }

        // Get job metadata to verify ownership and status
        const job = await jobStatusService.getJobMetadata(jobId);

        if (!job) {
            return res.status(404).json({
                success: false,
                message: 'Job not found or already deleted'
            });
        }

        // Verify tenant access
        if (tenantId && job.tenantId !== tenantId) {
            logger.warn(`⚠️ Unauthorized delete attempt for job ${jobId} by tenant ${tenantId}`);
            return res.status(403).json({
                success: false,
                message: 'Access denied'
            });
        }

        // Only allow deletion of completed or failed jobs
        if (job.status !== 'completed' && job.status !== 'failed') {
            return res.status(400).json({
                success: false,
                message: 'Can only delete completed or failed jobs'
            });
        }

        await jobStatusService.deleteJob(jobId);

        logger.info(`🗑️ Job ${jobId} deleted by user`);

        return res.json({
            success: true,
            message: 'Job deleted successfully'
        });

    } catch (error: any) {
        logger.error('❌ Error deleting job:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to delete job',
            error: error.message
        });
    }
});

export default router;
