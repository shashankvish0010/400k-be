import { S3Client, ListObjectsV2Command, HeadObjectCommand, DeleteObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import logger from '../utils/logger';

const BUCKET = process.env.AWS_S3_BUCKET as string;

export interface FileItem {
  id: string;
  name: string;
  isFolder: boolean;
  size: number;
  lastModified: Date;
  contentType: string;
  folderPath: string;
  parentPath: string | null;
  objectKey: string;
  status: string;
  downloadUrl?: string;
}

export interface FolderStructure {
  name: string;
  path: string;
  isFolder: boolean;
  children?: FolderStructure[];
  fileCount?: number;
  lastModified?: Date;
}

export interface BrowseResult {
  items: FileItem[];
  nextCursor?: string;
  hasMore: boolean;
  totalCount: number;
}

export interface SearchFilters {
  contentType?: string;
  dateFrom?: Date;
  dateTo?: Date;
  sizeMin?: number;
  sizeMax?: number;
  folderPath?: string;
}

// Enhanced caching system
const folderCache = new Map<string, { data: FolderStructure[]; timestamp: number }>();
const fileListCache = new Map<string, { data: BrowseResult; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const FILE_LIST_CACHE_TTL = 2 * 60 * 1000; // 2 minutes for file lists

// Cache statistics
const cacheStats = {
  hits: 0,
  misses: 0,
  evictions: 0,
};

// Cache cleanup function
function cleanupCache() {
  const now = Date.now();
  let evicted = 0;

  // Clean folder cache
  for (const [key, value] of folderCache.entries()) {
    if (now - value.timestamp > CACHE_TTL) {
      folderCache.delete(key);
      evicted++;
    }
  }

  // Clean file list cache
  for (const [key, value] of fileListCache.entries()) {
    if (now - value.timestamp > FILE_LIST_CACHE_TTL) {
      fileListCache.delete(key);
      evicted++;
    }
  }

  cacheStats.evictions += evicted;
  return evicted;
}

// Run cleanup every 5 minutes
setInterval(cleanupCache, 5 * 60 * 1000);

/**
 * List files and folders at a specific path with pagination
 */
export async function listFiles(
  prefix: string = '',
  cursor?: string,
  limit: number = 50,
  tenantId?: string,
  bucket?: string
): Promise<BrowseResult> {
  const targetBucket = bucket || BUCKET;
  try {
    logger.info(`📁 Listing files in bucket "${targetBucket}" at prefix: "${prefix}"`);

    // Normalize prefix - ensure it ends with / for folders
    const normalizedPrefix = prefix && !prefix.endsWith('/') ? prefix + '/' : prefix;

    // Check cache first - if we have all items cached, use client-side pagination
    const allItemsCacheKey = `all-items-${targetBucket}-${normalizedPrefix}`;
    const cachedAllItems = fileListCache.get(allItemsCacheKey);

    if (cachedAllItems && Date.now() - cachedAllItems.timestamp < FILE_LIST_CACHE_TTL) {
      cacheStats.hits++;
      logger.info(`📦 Cache hit for all items ${allItemsCacheKey}`);

      // Apply pagination to cached data
      const pageNum = cursor ? parseInt(cursor) : 0;
      const startIndex = pageNum * limit;
      const endIndex = startIndex + limit;
      const paginatedItems = cachedAllItems.data.items.slice(startIndex, endIndex);
      const hasMore = endIndex < cachedAllItems.data.items.length;

      return {
        items: paginatedItems,
        nextCursor: hasMore ? String(pageNum + 1) : undefined,
        hasMore: hasMore,
        totalCount: cachedAllItems.data.items.length
      };
    }
    cacheStats.misses++;

    // List objects from S3 (only fetch all items once, then use client-side pagination)
    const s3Command = new ListObjectsV2Command({
      Bucket: targetBucket,
      Prefix: normalizedPrefix,
      Delimiter: '/',
      MaxKeys: 1000 // S3 max per request
    });

    const s3Response = await s3Client.send(s3Command);

    // Process folders (common prefixes)
    const folders: FileItem[] = [];
    if (s3Response.CommonPrefixes) {
      for (const commonPrefix of s3Response.CommonPrefixes) {
        const folderName = commonPrefix.Prefix?.replace(normalizedPrefix, '').replace('/', '') || '';
        if (folderName) {
          // Get the first file in this folder to determine upload date
          const folderPrefix = commonPrefix.Prefix || '';
          const folderContents = s3Response.Contents?.filter(obj =>
            obj.Key && obj.Key.startsWith(folderPrefix) && !obj.Key.replace(folderPrefix, '').includes('/')
          );

          // Use the upload date of the first file in the folder, or current date as fallback
          const lastModified = folderContents && folderContents.length > 0 && folderContents[0].LastModified
            ? folderContents[0].LastModified
            : new Date();

          folders.push({
            id: `folder-${commonPrefix.Prefix}`,
            name: folderName,
            isFolder: true,
            size: 0,
            lastModified: lastModified,
            contentType: 'folder',
            folderPath: commonPrefix.Prefix || '',
            parentPath: normalizedPrefix,
            objectKey: commonPrefix.Prefix || '',
            status: 'active'
          });
        }
      }
    }

    // Process files
    const files: FileItem[] = [];
    if (s3Response.Contents) {
      for (const s3Object of s3Response.Contents) {
        if (!s3Object.Key || s3Object.Key.endsWith('/')) continue;

        const fileName = s3Object.Key.split('/').pop() || '';

        files.push({
          id: s3Object.Key,
          name: fileName,
          isFolder: false,
          size: s3Object.Size || 0,
          lastModified: s3Object.LastModified || new Date(),
          contentType: (s3Object as any).ContentType || 'application/octet-stream',
          folderPath: normalizedPrefix,
          parentPath: normalizedPrefix,
          objectKey: s3Object.Key,
          status: 'active'
        });
      }
    }

    // Combine and sort (folders first by date, then files by date)
    const allItems = [...folders, ...files].sort((a, b) => {
      // Folders come first
      if (a.isFolder && !b.isFolder) return -1;
      if (!a.isFolder && b.isFolder) return 1;

      // Both same type: sort by lastModified (newest first)
      const dateA = new Date(a.lastModified).getTime();
      const dateB = new Date(b.lastModified).getTime();
      return dateB - dateA;
    });

    // Store all items in cache for client-side pagination
    fileListCache.set(allItemsCacheKey, {
      data: { items: allItems, totalCount: allItems.length, hasMore: allItems.length > limit },
      timestamp: Date.now()
    });
    logger.info(`📦 Cached all items for ${allItemsCacheKey}`);

    // Apply pagination based on cursor
    const pageNum = cursor ? parseInt(cursor) : 0;
    const startIndex = pageNum * limit;
    const endIndex = startIndex + limit;
    const paginatedItems = allItems.slice(startIndex, endIndex);

    // Check if there are more items
    const hasMore = endIndex < allItems.length;

    return {
      items: paginatedItems,
      nextCursor: hasMore ? String(pageNum + 1) : undefined,
      hasMore: hasMore,
      totalCount: allItems.length
    };

  } catch (error) {
    logger.error('❌ Error listing files:', error);
    throw new Error('Failed to list files');
  }
}

/**
 * Get folder tree structure for navigation
 */
export async function getFolderStructure(
  prefix: string = '',
  maxDepth: number = 3,
  tenantId?: string,
  bucket?: string
): Promise<FolderStructure[]> {
  const targetBucket = bucket || BUCKET;
  const cacheKey = `tree-${targetBucket}-${prefix}-${maxDepth}`;
  const cached = folderCache.get(cacheKey);

  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }

  try {

    const folders: FolderStructure[] = [];
    const normalizedPrefix = prefix && !prefix.endsWith('/') ? prefix + '/' : prefix;

    // List objects to get immediate children
    const s3Command = new ListObjectsV2Command({
      Bucket: targetBucket,
      Prefix: normalizedPrefix,
      Delimiter: '/',
      MaxKeys: 1000
    });

    const s3Response = await s3Client.send(s3Command);

    if (s3Response.CommonPrefixes) {
      for (const commonPrefix of s3Response.CommonPrefixes) {
        const folderName = commonPrefix.Prefix?.replace(normalizedPrefix, '').replace('/', '') || '';
        if (folderName) {
          const folderPath = commonPrefix.Prefix || '';

          // Get file count for this folder
          const fileCount = await getFileCount(folderPath, targetBucket);

          // Recursively get children if not at max depth
          let children: FolderStructure[] = [];
          if (maxDepth > 1) {
            children = await getFolderStructure(folderPath, maxDepth - 1, tenantId, targetBucket);
          }

          folders.push({
            name: folderName,
            path: folderPath,
            isFolder: true,
            children,
            fileCount,
            lastModified: new Date() // S3 doesn't provide folder modification time
          });
        }
      }
    }

    // Cache the result
    folderCache.set(cacheKey, {
      data: folders,
      timestamp: Date.now()
    });

    return folders;

  } catch (error) {
    logger.error('❌ Error building folder tree:', error);
    throw new Error('Failed to build folder tree');
  }
}

/**
 * Search files with filters - search S3 bucket directly
 */
export async function searchFiles(
  query: string,
  filters: SearchFilters = {},
  limit: number = 50,
  tenantId?: string,
  bucket?: string
): Promise<{ results: FileItem[]; total: number; query: string; filters: SearchFilters }> {
  const targetBucket = bucket || BUCKET;
  try {
    logger.info(`🔍 Searching S3 bucket "${targetBucket}" with query: "${query}"`);

    // List all objects from S3 to search through them
    const allItems: FileItem[] = [];
    let continuationToken: string | undefined;
    const maxIterations = 100; // Safety limit
    let foundEnough = false; // Flag to track if we have enough results

    for (let i = 0; i < maxIterations; i++) {
      // Early exit if we already have enough results
      if (foundEnough) break;

      const listCommand = new ListObjectsV2Command({
        Bucket: targetBucket,
        Prefix: filters.folderPath || '',
        MaxKeys: 1000,
        ContinuationToken: continuationToken
      });

      const s3Response = await s3Client.send(listCommand);

      // Process files
      if (s3Response.Contents) {
        for (const s3Object of s3Response.Contents) {
          if (!s3Object.Key || s3Object.Key.endsWith('/')) continue;

          const fileName = s3Object.Key.split('/').pop() || '';

          // Simple search: check if query is in filename
          if (!fileName.toLowerCase().includes(query.toLowerCase())) {
            continue;
          }

          // Apply additional filters
          if (filters.contentType) {
            const contentType = (s3Object as any).ContentType || '';
            if (!contentType.includes(filters.contentType)) {
              continue;
            }
          }

          if (filters.sizeMin && s3Object.Size) {
            if (s3Object.Size < filters.sizeMin) continue;
          }

          if (filters.sizeMax && s3Object.Size) {
            if (s3Object.Size > filters.sizeMax) continue;
          }

          if (filters.dateFrom && s3Object.LastModified) {
            if (s3Object.LastModified < filters.dateFrom) continue;
          }

          if (filters.dateTo && s3Object.LastModified) {
            if (s3Object.LastModified > filters.dateTo) continue;
          }

          // Extract folder path from object key
          const pathParts = s3Object.Key.split('/');
          const folderPath = pathParts.length > 1 ? pathParts.slice(0, -1).join('/') + '/' : '';

          allItems.push({
            id: s3Object.Key,
            name: fileName,
            isFolder: false,
            size: s3Object.Size || 0,
            lastModified: s3Object.LastModified || new Date(),
            contentType: (s3Object as any).ContentType || 'application/octet-stream',
            folderPath: folderPath,
            parentPath: folderPath.length > 0 ? folderPath.split('/').slice(0, -2).join('/') + '/' : null,
            objectKey: s3Object.Key,
            status: 'active'
          });

          // If we have enough results, set flag and break from inner loop
          if (allItems.length >= limit) {
            foundEnough = true;
            break;
          }
        }
      }

      // If no more items in S3, break
      if (!s3Response.IsTruncated) break;

      continuationToken = s3Response.NextContinuationToken;
    }

    logger.info(`✅ Found ${allItems.length} files matching search query`);

    return {
      results: allItems.slice(0, limit),
      total: allItems.length,
      query,
      filters
    };

  } catch (error) {
    logger.error('❌ Error searching files in S3:', error);
    throw new Error('Failed to search files');
  }
}

/**
 * Get file metadata
 */
export async function getFileMetadata(objectKey: string, tenantId?: string, bucket?: string): Promise<FileItem | null> {
  const targetBucket = bucket || BUCKET;
  try {
    // Get S3 metadata
    const headCommand = new HeadObjectCommand({
      Bucket: targetBucket,
      Key: objectKey
    });

    const s3Response = await s3Client.send(headCommand);

    if (!s3Response.LastModified) {
      return null;
    }

    // Extract folder path from object key
    const pathParts = objectKey.split('/');
    const fileName = pathParts[pathParts.length - 1];
    const folderPath = pathParts.length > 1 ? pathParts.slice(0, -1).join('/') + '/' : '';

    return {
      id: objectKey,
      name: fileName,
      isFolder: false,
      size: s3Response.ContentLength || 0,
      lastModified: s3Response.LastModified || new Date(),
      contentType: s3Response.ContentType || 'application/octet-stream',
      folderPath: folderPath,
      parentPath: folderPath.length > 0 ? folderPath.split('/').slice(0, -2).join('/') + '/' : null,
      objectKey: objectKey,
      status: 'active'
    };

  } catch (error) {
    logger.error('❌ Error getting file metadata:', error);
    return null;
  }
}

/**
 * Move file to a different folder
 */
export async function moveFile(
  oldKey: string,
  newKey: string,
  tenantId?: string,
  bucket?: string
): Promise<boolean> {
  const targetBucket = bucket || BUCKET;
  try {
    logger.info(`📦 Moving file in bucket "${targetBucket}" from ${oldKey} to ${newKey}`);

    // Copy object to new location
    const copyCommand = new CopyObjectCommand({
      Bucket: targetBucket,
      CopySource: `${targetBucket}/${oldKey}`,
      Key: newKey
    });

    await s3Client.send(copyCommand);

    // Delete old object
    const deleteCommand = new DeleteObjectCommand({
      Bucket: targetBucket,
      Key: oldKey
    });

    await s3Client.send(deleteCommand);

    // Clear both caches
    folderCache.clear();
    fileListCache.clear();

    return true;

  } catch (error) {
    logger.error('❌ Error moving file:', error);
    throw new Error('Failed to move file');
  }
}

/**
 * Delete folder and all its contents
 */
export async function deleteFolder(folderPath: string, tenantId?: string, bucket?: string): Promise<boolean> {
  const targetBucket = bucket || BUCKET;
  try {
    logger.info(`🗑️ Deleting folder in bucket "${targetBucket}": ${folderPath}`);

    // Ensure folder path ends with /
    const normalizedPath = folderPath.endsWith('/') ? folderPath : folderPath + '/';

    // List all objects in the folder
    const listCommand = new ListObjectsV2Command({
      Bucket: targetBucket,
      Prefix: normalizedPath,
      MaxKeys: 1000
    });

    const listResponse = await s3Client.send(listCommand);

    if (!listResponse.Contents || listResponse.Contents.length === 0) {
      logger.info(`📁 Folder ${folderPath} is empty, nothing to delete`);
      return true;
    }

    // Delete all files in the folder
    const deletePromises = listResponse.Contents.map(async (object) => {
      if (object.Key) {
        const deleteCommand = new DeleteObjectCommand({
          Bucket: targetBucket,
          Key: object.Key
        });
        await s3Client.send(deleteCommand);
        logger.info(`🗑️ Deleted file: ${object.Key}`);
      }
    });

    await Promise.all(deletePromises);

    // Clear both caches
    folderCache.clear();
    fileListCache.clear();

    logger.info(`✅ Successfully deleted folder: ${folderPath}`);
    return true;

  } catch (error) {
    logger.error('❌ Error deleting folder:', error);
    throw new Error('Failed to delete folder');
  }
}

/**
 * Delete file or folder
 */
export async function deleteFile(objectKey: string, tenantId?: string, bucket?: string): Promise<boolean> {
  try {
    logger.info(`🗑️ Deleting: ${objectKey}`);

    // Check if it's a folder (ends with /) or a file
    if (objectKey.endsWith('/')) {
      // It's a folder, use folder deletion
      return await deleteFolder(objectKey, tenantId, bucket);
    } else {
      // It's a file, use regular file deletion
      const targetBucket = bucket || BUCKET;
      const deleteCommand = new DeleteObjectCommand({
        Bucket: targetBucket,
        Key: objectKey
      });

      await s3Client.send(deleteCommand);

      // Clear both caches
      folderCache.clear();
      fileListCache.clear();

      logger.info(`✅ Successfully deleted file: ${objectKey}`);
      return true;
    }

  } catch (error) {
    logger.error('❌ Error deleting:', error);
    throw new Error('Failed to delete');
  }
}

/**
 * Get file count for a folder
 */
async function getFileCount(folderPath: string, bucket?: string): Promise<number> {
  const targetBucket = bucket || BUCKET;
  try {
    const s3Command = new ListObjectsV2Command({
      Bucket: targetBucket,
      Prefix: folderPath,
      Delimiter: '/',
      MaxKeys: 1 // We only need the count
    });

    const s3Response = await s3Client.send(s3Command);
    return s3Response.KeyCount || 0;

  } catch (error) {
    logger.error('❌ Error getting file count:', error);
    return 0;
  }
}

/**
 * Get storage statistics
 */
export async function getStorageStats(tenantId?: string, bucket?: string): Promise<{
  totalFiles: number;
  totalSize: number;
  byFolder: { [folderPath: string]: { count: number; size: number } };
}> {
  const targetBucket = bucket || BUCKET;
  try {
    // List all objects from S3
    const allItems: { objectKey: string; size: number; folderPath: string }[] = [];
    let continuationToken: string | undefined;

    while (true) {
      const listCommand = new ListObjectsV2Command({
        Bucket: targetBucket,
        MaxKeys: 1000,
        ContinuationToken: continuationToken
      });

      const s3Response = await s3Client.send(listCommand);

      if (s3Response.Contents) {
        for (const obj of s3Response.Contents) {
          if (!obj.Key || obj.Key.endsWith('/')) continue;

          const pathParts = obj.Key.split('/');
          const folderPath = pathParts.length > 1 ? pathParts.slice(0, -1).join('/') + '/' : 'root';

          allItems.push({
            objectKey: obj.Key,
            size: obj.Size || 0,
            folderPath
          });
        }
      }

      if (!s3Response.IsTruncated) break;
      continuationToken = s3Response.NextContinuationToken;
    }

    const stats = {
      totalFiles: allItems.length,
      totalSize: 0,
      byFolder: {} as { [folderPath: string]: { count: number; size: number } }
    };

    for (const item of allItems) {
      stats.totalSize += item.size;

      if (!stats.byFolder[item.folderPath]) {
        stats.byFolder[item.folderPath] = { count: 0, size: 0 };
      }
      stats.byFolder[item.folderPath].count++;
      stats.byFolder[item.folderPath].size += item.size;
    }

    return stats;

  } catch (error) {
    logger.error('❌ Error getting storage stats:', error);
    throw new Error('Failed to get storage statistics');
  }
}

/**
 * Get cache statistics
 */
export function getCacheStats(): {
  hits: number;
  misses: number;
  evictions: number;
  hitRate: number;
  folderCacheSize: number;
  fileListCacheSize: number;
} {
  const total = cacheStats.hits + cacheStats.misses;
  return {
    ...cacheStats,
    hitRate: total > 0 ? (cacheStats.hits / total) * 100 : 0,
    folderCacheSize: folderCache.size,
    fileListCacheSize: fileListCache.size,
  };
}

/**
 * Clear all caches
 */
export function clearCache(): void {
  folderCache.clear();
  fileListCache.clear();
  cacheStats.hits = 0;
  cacheStats.misses = 0;
  cacheStats.evictions = 0;
  logger.info('🧹 All caches cleared');
}

/**
 * Clear cache for specific prefix
 */
export function clearCacheForPrefix(prefix: string): void {
  const normalizedPrefix = prefix && !prefix.endsWith('/') ? prefix + '/' : prefix;

  // Clear folder cache
  for (const key of folderCache.keys()) {
    if (key.includes(normalizedPrefix)) {
      folderCache.delete(key);
    }
  }

  // Clear file list cache
  for (const key of fileListCache.keys()) {
    if (key.includes(normalizedPrefix)) {
      fileListCache.delete(key);
    }
  }

  logger.info(`🧹 Cache cleared for prefix: ${normalizedPrefix}`);
}
