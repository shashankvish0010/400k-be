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

export const getS3DownloadUrl = async (objectKey: string, expiresInSeconds = 3600): Promise<string> => {
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  const getCmd = new GetObjectCommand({ Bucket: BUCKET, Key: objectKey });
  return getSignedUrl(s3Client, getCmd, { expiresIn: expiresInSeconds });
};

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