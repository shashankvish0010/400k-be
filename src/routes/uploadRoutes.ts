import { Router } from 'express';
import { initBatch, getBatch, requeueFailedItems, presignSingleItem, verifyItem } from '../Controllers/uploadFilesController';

const router = Router();

router.post('/batch', initBatch);
router.get('/batch/:batchId', getBatch);
router.post('/batch/:batchId/requeue-failed', requeueFailedItems);
router.post('/item/:itemId/presign', presignSingleItem);
router.post('/item/:itemId/verify', verifyItem);

export default router; 