import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { getProcessingJob, listProcessingJobs } from '../Controllers/processingJobController';

const router = Router();

// Get processing job status by jobId
router.get('/:jobId', authenticateToken, getProcessingJob);

// List processing jobs (with pagination)
router.get('/', authenticateToken, listProcessingJobs);

export default router;

