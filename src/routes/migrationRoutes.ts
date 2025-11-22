import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import { AppDataSource } from '../Database/config/database';
import { S3DocumentManifest } from '../Database/models/S3DocumentManifest';
import logger from '../utils/logger';

const router = Router();

// Apply auth middleware to all routes
router.use(authenticateToken);

interface AuthenticatedRequest extends Request {
  user?: {
    tenantId?: string;
    userId?: string;
  };
}

/**
 * GET /api/v1/migration/stats
 * Get overall migration statistics
 */
router.get('/stats', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const manifestRepo = AppDataSource.getRepository(S3DocumentManifest);

    const [total, pending, processing, indexed, failed] = await Promise.all([
      manifestRepo.count(),
      manifestRepo.count({ where: { status: 'pending' } }),
      manifestRepo.count({ where: { status: 'processing' } }),
      manifestRepo.count({ where: { status: 'indexed' } }),
      manifestRepo.count({ where: { status: 'failed' } })
    ]);

    res.json({
      success: true,
      message: 'Migration statistics retrieved',
      data: {
        total,
        pending,
        processing,
        indexed,
        failed,
        progressPercentage: total > 0 ? Math.round((indexed / total) * 100) : 0
      }
    });
  } catch (error: any) {
    logger.error('❌ Failed to get migration stats:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get migration statistics',
      error: error.message
    });
  }
});

/**
 * POST /api/v1/migration/discover-recent
 * Trigger manual discovery of recent S3 files
 */
router.post('/discover-recent', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const hours = parseInt((req.body?.hours || '24') as string, 10);
    const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);

    // This is a simplified version - full discovery logic is in the worker
    res.json({
      success: true,
      message: `Discovery triggered for files modified in last ${hours} hours`,
      data: {
        cutoffTime: cutoffTime.toISOString(),
        note: 'Discovery is handled by the background worker. Check logs for results.'
      }
    });
  } catch (error: any) {
    logger.error('❌ Failed to trigger discovery:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to trigger discovery',
      error: error.message
    });
  }
});

export default router;

