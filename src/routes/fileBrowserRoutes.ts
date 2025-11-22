import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import {
  browseFiles,
  getFolderTree,
  searchFilesEndpoint,
  getFileMetadataEndpoint,
  moveFileEndpoint,
  deleteFileEndpoint,
  getStorageStatsEndpoint,
  generateDownloadUrl,
  getCacheStatsEndpoint,
  clearCacheEndpoint,
  clearCachePrefix
} from '../Controllers/fileBrowserController';

const router = Router();

// Apply authentication to all routes
router.use(authenticateToken);

/**
 * Browse files and folders at a specific path
 * GET /api/files/browse?prefix=&cursor=&limit=50
 */
router.get('/browse', browseFiles);

/**
 * Get folder tree structure for navigation
 * GET /api/files/tree?prefix=&maxDepth=3
 */
router.get('/tree', getFolderTree);

/**
 * Search files with filters
 * GET /api/files/search?q=&folder=&contentType=&dateFrom=&dateTo=&sizeMin=&sizeMax=&limit=50
 */
router.get('/search', searchFilesEndpoint);

/**
 * Get file metadata
 * GET /api/files/:objectKey/metadata
 */
router.get('/:objectKey/metadata', getFileMetadataEndpoint);

/**
 * Move file to a different folder
 * POST /api/files/move
 */
router.post('/move', moveFileEndpoint);

/**
 * Delete file
 * DELETE /api/files/:objectKey
 */
router.delete('/:objectKey', deleteFileEndpoint);

/**
 * Get storage statistics
 * GET /api/files/stats
 */
router.get('/stats', getStorageStatsEndpoint);

/**
 * Generate download URL for a file
 * POST /api/files/download-url
 */
router.post('/download-url', generateDownloadUrl);

/**
 * Get cache statistics
 * GET /api/files/cache/stats
 */
router.get('/cache/stats', getCacheStatsEndpoint);

/**
 * Clear all caches
 * POST /api/files/cache/clear
 */
router.post('/cache/clear', clearCacheEndpoint);

/**
 * Clear cache for specific prefix
 * POST /api/files/cache/clear-prefix
 */
router.post('/cache/clear-prefix', clearCachePrefix);

export default router;
