/**
 * Source Utilities
 * 
 * Centralized utilities for source/chunk processing:
 * - S3 URL generation
 * - Source text sanitization
 * - Original filename extraction
 */

import logger from './logger';

/**
 * Generate S3 URL, S3 key, and original filename for a source/chunk
 * Handles fallback logic and filename extraction
 */
export async function generateSourceS3Url(
  docId: string,
  s3Key?: string,
  originalFileName?: string,
  chunkId?: string,
  existingS3Url?: string
): Promise<{
  s3Url: string | undefined;
  s3Key: string;
  originalFileName: string;
}> {
  // Preserve existing S3 URL if provided
  let finalS3Url: string | undefined = existingS3Url;
  let finalS3Key = s3Key || docId;
  let finalOriginalFileName = originalFileName;

  // Generate presigned S3 URL from doc_id if not present
  if (!finalS3Url && docId) {
    // Only generate fallback S3 URL if doc_id looks like a proper S3 key (contains path separators)
    // Don't generate URLs for plain UUIDs
    if (docId.includes('/') || docId.includes('documents')) {
      try {
        const { getS3DownloadUrl } = await import('../services/s3Service');
        finalS3Url = await getS3DownloadUrl(docId, 3600); // 1 hour expiry
        finalS3Key = docId;
        if (chunkId) {
          logger.info(`🔧 Generated presigned S3 URL for chunk ${chunkId}:`, finalS3Url);
        }
      } catch (error) {
        logger.warn(`⚠️ Failed to generate presigned URL for doc ${docId}:`, error);
      }
    } else {
      if (chunkId) {
        logger.info(`⚠️ Skipping fallback S3 URL generation for chunk ${chunkId} - doc_id appears to be a UUID: ${docId}`);
      }
    }
  }

  // Extract original file name from s3_key if original_file_name is undefined
  if (!finalOriginalFileName && finalS3Key) {
    // Extract filename from s3_key (e.g., "documents/uuid-filename.docx" -> "filename.docx")
    const pathParts = finalS3Key.split('/');
    const filename = pathParts[pathParts.length - 1];
    // Remove UUID prefix if present (e.g., "uuid-filename.docx" -> "filename.docx")
    finalOriginalFileName = filename.replace(/^[a-f0-9-]+-/, '');
  }

  return {
    s3Url: finalS3Url,
    s3Key: finalS3Key,
    originalFileName: finalOriginalFileName || ''
  };
}

/**
 * Sanitize source text to remove null bytes and control characters
 * PostgreSQL JSONB cannot contain null bytes (\u0000)
 */
export function sanitizeSourceText(text: string | undefined | null): string {
  if (!text) return '';
  
  return text
    .replace(/\u0000/g, '') // Remove null bytes
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '') // Remove other control characters
    .trim();
}

/**
 * Sanitize sources array to remove null bytes and other problematic characters for PostgreSQL JSONB
 */
export function sanitizeSources(sources: any[] | undefined): any[] | undefined {
  if (!sources) return sources;
  return sources.map(source => ({
    ...source,
    text: sanitizeSourceText(source.text)
  }));
}

