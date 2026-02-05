import { S3Client, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'stream';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import logger from '../utils/logger';

const REGION = process.env.AWS_REGION as string;
const BUCKET = process.env.AWS_S3_BUCKET as string;

if (!REGION || !BUCKET) {
  // eslint-disable-next-line no-console
  logger.warn('S3 configuration missing. Ensure AWS_REGION and AWS_S3_BUCKET are set.');
}

export const s3Client = new S3Client({
  region: REGION,
  useAccelerateEndpoint: process.env.AWS_S3_ACCELERATE === 'true',
  credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY ? {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
  } : undefined,
});

export const uploadBufferToS3 = async (
  objectKey: string,
  buffer: Buffer,
  contentType: string,
  bucket?: string
): Promise<void> => {
  const targetBucket = bucket || BUCKET;
  const cmd = new PutObjectCommand({
    Bucket: targetBucket,
    Key: objectKey,
    Body: buffer,
    ContentType: contentType,
  });
  await s3Client.send(cmd);
};

export const getPresignedGetUrl = async (objectKey: string, expiresInSeconds = 3600, bucket?: string): Promise<string> => {
  const targetBucket = bucket || BUCKET;
  const cmd = new HeadObjectCommand({ Bucket: targetBucket, Key: objectKey });
  await s3Client.send(cmd).catch(() => {
    // no-op: we still allow generating URL even if not yet present; callers may handle 404 when used
  });
  const getCmd = new PutObjectCommand({ Bucket: targetBucket, Key: objectKey });
  const realGetCmd = new GetObjectCommand({ Bucket: targetBucket, Key: objectKey });
  return getSignedUrl(s3Client, realGetCmd, { expiresIn: expiresInSeconds });
};

export const getPresignedPutUrl = async (
  objectKey: string,
  contentType: string,
  expiresInSeconds = 900,
  bucket?: string
): Promise<string> => {
  const targetBucket = bucket || BUCKET;
  const putCmd = new PutObjectCommand({ Bucket: targetBucket, Key: objectKey, ContentType: contentType });
  return getSignedUrl(s3Client, putCmd, { expiresIn: expiresInSeconds });
};

export const generateS3Url = (objectKey: string, bucket?: string, region?: string): string => {
  const targetBucket = bucket || BUCKET;
  const targetRegion = region || REGION;
  return `https://${targetBucket}.s3.${targetRegion}.amazonaws.com/${objectKey}`;
};

function buildContentDisposition(fileName?: string, objectKey?: string): string | undefined {
  let finalFileName = fileName;

  // If no fileName provided, try to extract from objectKey
  if (!finalFileName && objectKey) {
    const keyParts = objectKey.split('/');
    const fileNameFromKey = keyParts[keyParts.length - 1];
    if (fileNameFromKey && fileNameFromKey !== objectKey && fileNameFromKey.includes('.')) {
      // Try to extract filename from UUID-filename pattern
      const uuidMatch = fileNameFromKey.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(.+)$/i);
      if (uuidMatch && uuidMatch[1]) {
        finalFileName = uuidMatch[1];
      } else {
        finalFileName = fileNameFromKey;
      }
    }
  }

  if (!finalFileName) {
    return 'attachment';
  }

  const sanitized = finalFileName.replace(/[\r\n"]/g, '_');
  return `attachment; filename="${sanitized}"`;
}

export const getS3DownloadUrl = async (
  objectKey: string,
  expiresInSeconds = 3600,
  fileName?: string,
  bucket?: string
): Promise<string> => {
  const targetBucket = bucket || BUCKET;
  const getCmd = new GetObjectCommand({
    Bucket: targetBucket,
    Key: objectKey,
    ResponseContentDisposition: buildContentDisposition(fileName, objectKey),
  });
  return getSignedUrl(s3Client, getCmd, { expiresIn: expiresInSeconds });
};

export async function s3ObjectExists(objectKey: string, bucket?: string): Promise<boolean> {
  const targetBucket = bucket || BUCKET;
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: targetBucket, Key: objectKey }));
    return true;
  } catch (error: any) {
    const status = error?.$metadata?.httpStatusCode;
    const code = error?.Code || error?.code || error?.name;
    if (status === 404 || code === 'NotFound' || code === 'NoSuchKey') {
      return false;
    }
    logger.error('❌ Error checking S3 object existence:', {
      objectKey,
      bucket: targetBucket,
      error
    });
    throw error;
  }
}

/**
 * Get S3 object size without downloading the file
 * Returns file size in bytes, or null if object doesn't exist
 */
export async function getS3ObjectSize(objectKey: string, bucket?: string): Promise<number | null> {
  const targetBucket = bucket || BUCKET;
  try {
    const command = new HeadObjectCommand({ Bucket: targetBucket, Key: objectKey });
    const response = await s3Client.send(command);
    return response.ContentLength || null;
  } catch (error: any) {
    const status = error?.$metadata?.httpStatusCode;
    const code = error?.Code || error?.code || error?.name;
    if (status === 404 || code === 'NotFound' || code === 'NoSuchKey') {
      return null;
    }
    logger.error('❌ Error getting S3 object size:', {
      objectKey,
      bucket: targetBucket,
      error
    });
    throw error;
  }
}

// Streaming upload function to avoid loading entire file into memory
export const uploadStreamToS3 = async (
  objectKey: string,
  stream: Readable,
  contentType: string,
  bucket?: string
): Promise<void> => {
  const targetBucket = bucket || BUCKET;
  const upload = new Upload({
    client: s3Client,
    params: {
      Bucket: targetBucket,
      Key: objectKey,
      Body: stream,
      ContentType: contentType,
    },
  });

  await upload.done();
};

/**
 * Count total number of objects in S3 bucket (total documents)
 * This counts all objects in the bucket, optionally filtered by prefix
 * Optimized with iteration limit to prevent timeout
 */
export const countS3Objects = async (prefix?: string, maxIterations: number = 50, bucket?: string): Promise<number> => {
  const targetBucket = bucket || BUCKET;
  if (!targetBucket) {
    logger.warn('⚠️ S3 bucket not configured. Cannot count objects.');
    return 0;
  }

  try {
    let totalCount = 0;
    let continuationToken: string | undefined;
    let iterations = 0;
    const startTime = Date.now();
    const maxTime = 20000; // 20 seconds max

    do {
      // Check timeout
      if (Date.now() - startTime > maxTime) {
        logger.warn(`⚠️ S3 counting timeout after ${maxTime}ms. Returning count so far: ${totalCount}`);
        break;
      }

      // Check iteration limit
      if (iterations >= maxIterations) {
        logger.warn(`⚠️ S3 counting reached iteration limit (${maxIterations}). Returning count so far: ${totalCount}`);
        break;
      }

      const command = new ListObjectsV2Command({
        Bucket: targetBucket,
        Prefix: prefix,
        MaxKeys: 1000,
        ContinuationToken: continuationToken
      });

      const response = await s3Client.send(command);
      const objectCount = response.KeyCount || (response.Contents?.length || 0);
      totalCount += objectCount;

      continuationToken = response.NextContinuationToken;
      iterations++;

      // Log progress for large buckets
      if (iterations % 10 === 0) {
        logger.info(`📊 S3 counting progress: ${totalCount} objects so far (${iterations} iterations)`);
      }
    } while (continuationToken);

    const elapsed = Date.now() - startTime;
    logger.info(`📊 S3 Bucket (${targetBucket}): ${totalCount} total objects${prefix ? ` (prefix: ${prefix})` : ''} (${iterations} iterations, ${elapsed}ms)`);

    return totalCount;
  } catch (error) {
    logger.error('❌ Failed to count S3 objects:', error);
    return 0;
  }
};