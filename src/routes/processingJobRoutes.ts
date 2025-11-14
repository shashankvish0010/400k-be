import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import { AppDataSource } from '../Database/config/database';
import { DocumentProcessingJob } from '../Database/models/DocumentProcessingJob';

const router = Router();

interface AuthenticatedRequest extends Request {
  user?: {
    tenantId?: string;
    userId?: string;
  };
}

// Get processing job status by jobId
router.get('/:jobId', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { jobId } = req.params;
    
    const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
    const job = await jobRepo.findOne({ 
      where: { jobId },
      // Optional: filter by tenant for security
      // where: { jobId, tenantId: req.user?.tenantId }
    });
    
    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Processing job not found'
      });
    }
    
    return res.json({
      success: true,
      data: {
        jobId: job.jobId,
        status: job.status,
        totalChunks: job.totalChunks,
        completedChunks: job.completedChunks,
        failedChunks: job.failedChunks,
        progressPercentage: job.getProgressPercentage(),
        totalPages: job.totalPages,
        s3Key: job.s3Key,
        requiresOCR: job.requiresOCR,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        processingTimeSeconds: job.processingTimeSeconds,
        errorMessage: job.errorMessage,
        chunkProgress: job.chunkProgress
      }
    });
    
  } catch (error: any) {
    console.error('❌ Failed to get processing job status:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get processing job status',
      error: error.message
    });
  }
});

// List processing jobs (with pagination)
router.get('/', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const status = req.query.status as string;
    
    const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
    
    const whereClause: any = {};
    if (req.user?.tenantId) {
      whereClause.tenantId = req.user.tenantId;
    }
    if (status) {
      whereClause.status = status;
    }
    
    const [jobs, total] = await jobRepo.findAndCount({
      where: whereClause,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit
    });
    
    return res.json({
      success: true,
      data: {
        jobs: jobs.map(job => ({
          jobId: job.jobId,
          status: job.status,
          totalChunks: job.totalChunks,
          completedChunks: job.completedChunks,
          failedChunks: job.failedChunks,
          progressPercentage: job.getProgressPercentage(),
          totalPages: job.totalPages,
          s3Key: job.s3Key,
          requiresOCR: job.requiresOCR,
          startedAt: job.startedAt,
          completedAt: job.completedAt,
          processingTimeSeconds: job.processingTimeSeconds,
          errorMessage: job.errorMessage
        })),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      }
    });
    
  } catch (error: any) {
    console.error('❌ Failed to list processing jobs:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to list processing jobs',
      error: error.message
    });
  }
});

export default router;

