import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'stream';

const REGION = process.env.AWS_REGION as string;
const BUCKET = process.env.AWS_S3_BUCKET as string;

if (!REGION || !BUCKET) {
  // eslint-disable-next-line no-console
  console.warn('S3 configuration missing. Ensure AWS_REGION and AWS_S3_BUCKET are set.');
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
  contentType: string
): Promise<void> => {
  const cmd = new PutObjectCommand({
    Bucket: BUCKET,
    Key: objectKey,
    Body: buffer,
    ContentType: contentType,
  });
  await s3Client.send(cmd);
};

export const getPresignedGetUrl = async (objectKey: string, expiresInSeconds = 3600): Promise<string> => {
  const cmd = new HeadObjectCommand({ Bucket: BUCKET, Key: objectKey });
  await s3Client.send(cmd).catch(() => {
    // no-op: we still allow generating URL even if not yet present; callers may handle 404 when used
  });
  const getCmd = new PutObjectCommand({ Bucket: BUCKET, Key: objectKey });
  // Note: For GET presign, we should use GetObjectCommand. Keeping lightweight: import lazily to avoid tree shaking issues.
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  const realGetCmd = new GetObjectCommand({ Bucket: BUCKET, Key: objectKey });
  return getSignedUrl(s3Client, realGetCmd, { expiresIn: expiresInSeconds });
};

export const getPresignedPutUrl = async (
  objectKey: string,
  contentType: string,
  expiresInSeconds = 900
): Promise<string> => {
  const putCmd = new PutObjectCommand({ Bucket: BUCKET, Key: objectKey, ContentType: contentType });
  return getSignedUrl(s3Client, putCmd, { expiresIn: expiresInSeconds });
};

export const generateS3Url = (objectKey: string): string => {
  return `https://${BUCKET}.s3.${REGION}.amazonaws.com/${objectKey}`;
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
  fileName?: string
): Promise<string> => {
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  const getCmd = new GetObjectCommand({
    Bucket: BUCKET,
    Key: objectKey,
    ResponseContentDisposition: buildContentDisposition(fileName, objectKey),
  });
  return getSignedUrl(s3Client, getCmd, { expiresIn: expiresInSeconds });
};

export async function s3ObjectExists(objectKey: string): Promise<boolean> {
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: objectKey }));
    return true;
  } catch (error: any) {
    const status = error?.$metadata?.httpStatusCode;
    const code = error?.Code || error?.code || error?.name;
    if (status === 404 || code === 'NotFound' || code === 'NoSuchKey') {
      return false;
    }
    console.error('❌ Error checking S3 object existence:', {
      objectKey,
      error
    });
    throw error;
  }
}

// Streaming upload function to avoid loading entire file into memory
export const uploadStreamToS3 = async (
  objectKey: string,
  stream: Readable,
  contentType: string
): Promise<void> => {
  const upload = new Upload({
    client: s3Client,
    params: {
      Bucket: BUCKET,
      Key: objectKey,
      Body: stream,
      ContentType: contentType,
    },
  });

  await upload.done();
};