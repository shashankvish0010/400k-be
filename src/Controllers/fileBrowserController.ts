import { Request, Response } from 'express';
import {
  listFiles,
  getFolderStructure,
  searchFiles,
  getFileMetadata,
  moveFile,
  deleteFile,
  getStorageStats,
  getCacheStats,
  clearCache,
  clearCacheForPrefix,
  SearchFilters
} from '../services/fileBrowserService';
import { getS3DownloadUrl } from '../services/s3Service';
import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import { updateDocumentS3KeyReferences } from '../services/searchService';
import { getS3BucketForRole } from '../utils/roleBasedConfig';
import logger from '../utils/logger';

interface AuthenticatedRequest extends Request {
  user?: {
    tenantId?: string;
    userId?: string;
    role?: string;
  };
}

/**
 * Browse files and folders at a specific path
 * GET /api/files/browse?prefix=&cursor=&limit=50
 */
export const browseFiles = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { prefix = '', cursor, limit = 50 } = req.query;
    const bucket = getS3BucketForRole(req.user?.role);

    const result = await listFiles(
      prefix as string,
      cursor as string,
      parseInt(limit as string),
      req.user?.tenantId,
      bucket
    );

    // Generate download URLs for files
    const itemsWithUrls = await Promise.all(
      result.items.map(async (item) => {
        if (!item.isFolder) {
          try {
            const downloadUrl = await getS3DownloadUrl(item.objectKey, 3600, undefined, bucket); // 1 hour expiry
            return { ...item, downloadUrl };
          } catch (error) {
            logger.warn(`Failed to generate download URL for ${item.objectKey}:`, error);
            return item;
          }
        }
        return item;
      })
    );

    return res.json({
      success: true,
      data: {
        ...result,
        items: itemsWithUrls
      }
    });

  } catch (error: any) {
    logger.error('Browse files error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to browse files',
      error: error.message
    });
  }
};

/**
 * Get folder tree structure for navigation
 * GET /api/files/tree?prefix=&maxDepth=3
 */
export const getFolderTree = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { prefix = '', maxDepth = 3 } = req.query;
    const bucket = getS3BucketForRole(req.user?.role);

    const tree = await getFolderStructure(
      prefix as string,
      parseInt(maxDepth as string),
      req.user?.tenantId,
      bucket
    );

    return res.json({
      success: true,
      data: tree
    });

  } catch (error: any) {
    logger.error('Get folder tree error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get folder tree',
      error: error.message
    });
  }
};

/**
 * Search files with filters
 * GET /api/files/search?q=&folder=&contentType=&dateFrom=&dateTo=&sizeMin=&sizeMax=&limit=50
 */
export const searchFilesEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const {
      q = '',
      folder,
      contentType,
      dateFrom,
      dateTo,
      sizeMin,
      sizeMax,
      limit = 50
    } = req.query;

    if (!q || q.toString().trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Search query is required'
      });
    }

    const filters: SearchFilters = {};

    if (folder) filters.folderPath = folder as string;
    if (contentType) filters.contentType = contentType as string;
    if (dateFrom) filters.dateFrom = new Date(dateFrom as string);
    if (dateTo) filters.dateTo = new Date(dateTo as string);
    if (sizeMin) filters.sizeMin = parseInt(sizeMin as string);
    if (sizeMax) filters.sizeMax = parseInt(sizeMax as string);

    const bucket = getS3BucketForRole(req.user?.role);
    const searchResult = await searchFiles(
      q as string,
      filters,
      parseInt(limit as string),
      req.user?.tenantId,
      bucket
    );

    // Generate download URLs for files
    const resultsWithUrls = await Promise.all(
      searchResult.results.map(async (item) => {
        if (!item.isFolder) {
          try {
            const downloadUrl = await getS3DownloadUrl(item.objectKey, 3600, undefined, bucket);
            return { ...item, downloadUrl };
          } catch (error) {
            logger.warn(`Failed to generate download URL for ${item.objectKey}:`, error);
            return item;
          }
        }
        return item;
      })
    );

    return res.json({
      success: true,
      data: {
        results: resultsWithUrls,
        total: searchResult.total,
        query: searchResult.query,
        filters: searchResult.filters
      }
    });

  } catch (error: any) {
    logger.error('Search files error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to search files',
      error: error.message
    });
  }
};

/**
 * Get file metadata
 * GET /api/files/:objectKey/metadata
 */
export const getFileMetadataEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { objectKey } = req.params;

    if (!objectKey) {
      return res.status(400).json({
        success: false,
        message: 'Object key is required'
      });
    }

    const bucket = getS3BucketForRole(req.user?.role);
    const metadata = await getFileMetadata(objectKey, req.user?.tenantId, bucket);

    if (!metadata) {
      return res.status(404).json({
        success: false,
        message: 'File not found'
      });
    }

    // Generate download URL
    try {
      const downloadUrl = await getS3DownloadUrl(objectKey, 3600, undefined, bucket);
      metadata.downloadUrl = downloadUrl;
    } catch (error) {
      logger.warn(`Failed to generate download URL for ${objectKey}:`, error);
    }

    return res.json({
      success: true,
      data: metadata
    });

  } catch (error: any) {
    logger.error('Get file metadata error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get file metadata',
      error: error.message
    });
  }
};

/**
 * Move file to a different folder
 * POST /api/files/move
 */
export const moveFileEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { oldKey, newKey } = req.body;

    if (!oldKey || !newKey) {
      return res.status(400).json({
        success: false,
        message: 'Both oldKey and newKey are required'
      });
    }

    const bucket = getS3BucketForRole(req.user?.role);
    const success = await moveFile(oldKey, newKey, req.user?.tenantId, bucket);

    if (!success) {
      return res.status(500).json({
        success: false,
        message: 'Failed to move file'
      });
    }

    const pathParts = newKey.split('/');
    const newFileName = pathParts[pathParts.length - 1] || null;
    const newFolderPath = pathParts.length > 1 ? `${pathParts.slice(0, -1).join('/')}/` : null;
    const parentPath = newFolderPath
      ? (() => {
        const trimmed = newFolderPath.endsWith('/') ? newFolderPath.slice(0, -1) : newFolderPath;
        const segments = trimmed.split('/').filter(Boolean);
        if (segments.length <= 1) return null;
        return `${segments.slice(0, -1).join('/')}/`;
      })()
      : null;

    try {
      const uploadItemRepo = AppDataSource.getRepository(UploadItem);
      const uploadItem = await uploadItemRepo.findOne({ where: { objectKey: oldKey } });

      if (uploadItem) {
        uploadItem.objectKey = newKey;
        uploadItem.fileName = newFileName;
        uploadItem.folderPath = newFolderPath;
        uploadItem.parentPath = parentPath;
        await uploadItemRepo.save(uploadItem);

        await updateDocumentS3KeyReferences({
          docId: uploadItem.id,
          oldKey,
          newKey,
          originalFileName: newFileName ?? uploadItem.originalFileName
        });
      } else {
        await updateDocumentS3KeyReferences({
          oldKey,
          newKey,
          originalFileName: newFileName
        });
      }
    } catch (metaError) {
      logger.error('Failed to update metadata after move:', metaError);
    }

    return res.json({
      success: true,
      message: 'File moved successfully',
      data: { oldKey, newKey }
    });

  } catch (error: any) {
    logger.error('Move file error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to move file',
      error: error.message
    });
  }
};

/**
 * Delete file
 * DELETE /api/files/:objectKey
 */
export const deleteFileEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { objectKey } = req.params;

    if (!objectKey) {
      return res.status(400).json({
        success: false,
        message: 'Object key is required'
      });
    }

    const bucket = getS3BucketForRole(req.user?.role);
    const success = await deleteFile(objectKey, req.user?.tenantId, bucket);

    if (!success) {
      return res.status(500).json({
        success: false,
        message: 'Failed to delete file'
      });
    }

    return res.json({
      success: true,
      message: 'File deleted successfully'
    });

  } catch (error: any) {
    logger.error('Delete file error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete file',
      error: error.message
    });
  }
};

/**
 * Get storage statistics
 * GET /api/files/stats
 */
export const getStorageStatsEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const bucket = getS3BucketForRole(req.user?.role);
    const stats = await getStorageStats(req.user?.tenantId, bucket);

    return res.json({
      success: true,
      data: stats
    });

  } catch (error: any) {
    logger.error('Get storage stats error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get storage statistics',
      error: error.message
    });
  }
};

/**
 * Generate download URL for a file
 * POST /api/files/download-url
 */
export const generateDownloadUrl = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { objectKey, expiresIn = 3600, fileName } = req.body;

    if (!objectKey) {
      return res.status(400).json({
        success: false,
        message: 'Object key is required'
      });
    }

    const bucket = getS3BucketForRole(req.user?.role);
    const downloadUrl = await getS3DownloadUrl(objectKey, parseInt(expiresIn), fileName, bucket);

    return res.json({
      success: true,
      data: {
        downloadUrl,
        objectKey,
        expiresIn: parseInt(expiresIn)
      }
    });

  } catch (error: any) {
    logger.error('Generate download URL error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate download URL',
      error: error.message
    });
  }
};

/**
 * Get cache statistics
 * GET /api/files/cache/stats
 */
export const getCacheStatsEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const stats = getCacheStats();

    return res.json({
      success: true,
      data: stats
    });

  } catch (error: any) {
    logger.error('Get cache stats error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get cache statistics',
      error: error.message
    });
  }
};

/**
 * Clear all caches
 * POST /api/files/cache/clear
 */
export const clearCacheEndpoint = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    clearCache();

    return res.json({
      success: true,
      message: 'All caches cleared successfully'
    });

  } catch (error: any) {
    logger.error('Clear cache error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to clear caches',
      error: error.message
    });
  }
};

/**
 * Clear cache for specific prefix
 * POST /api/files/cache/clear-prefix
 */
export const clearCachePrefix = async (req: AuthenticatedRequest, res: Response): Promise<Response> => {
  try {
    const { prefix } = req.body;

    if (!prefix) {
      return res.status(400).json({
        success: false,
        message: 'Prefix is required'
      });
    }

    clearCacheForPrefix(prefix);

    return res.json({
      success: true,
      message: `Cache cleared for prefix: ${prefix}`
    });

  } catch (error: any) {
    logger.error('Clear cache prefix error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to clear cache for prefix',
      error: error.message
    });
  }
};

