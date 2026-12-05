import { SQSClient, SendMessageCommand, ReceiveMessageCommand, DeleteMessageCommand, GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import logger from '../utils/logger';

const SQS_REGION = (process.env.AWS_REGION as string) || (process.env.SQS_REGION as string);
export const SQS_QUEUE_URL = process.env.SQS_QUEUE_URL as string;

if (!SQS_QUEUE_URL) {
  // eslint-disable-next-line no-console
  logger.warn('SQS queue URL not configured. Set SQS_QUEUE_URL to enable ingestion worker.');
}

export const sqsClient = new SQSClient({
  region: SQS_REGION,
  credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY ? {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
  } : undefined,
});

export interface IngestMessageBody {
  type: 'INGEST_OBJECT' | 'PROCESS_LARGE_PDF' | 'PROCESS_MANY_PAGES_PDF' | 'PROCESS_IMAGE' | 'SPLIT_DOCUMENT' | 'PROCESS_PAGE_CHUNK';
  bucket: string;
  key: string;
  itemId?: string;
  contentType?: string;
  tenantId?: string;
  createdByUserId?: string | null;
  userRole?: string; // User role for bucket/index selection (admin, client, lawyer)
  // For large file processing
  requiresOCR?: boolean;
  pagesPerChunk?: number;
  ocrJobs?: string;
  // For page-based processing
  pageCount?: number;
  // For page chunk processing (parallel)
  jobId?: string; // Processing job ID
  chunkIndex?: number; // Chunk index (0-based)
  startPage?: number; // Start page for this chunk
  endPage?: number; // End page for this chunk
  totalChunks?: number; // Total number of chunks
  fileSizeBytes?: number; // File size in bytes
  // For image processing
  imageType?: string;
  // ACL / Tenant Fields
  userAccessList?: string[];
  // Retry mechanism
  retryCount?: number;
  maxRetries?: number;
}

export const enqueueIngest = async (msg: IngestMessageBody): Promise<void> => {
  if (!SQS_QUEUE_URL) {
    logger.warn('⚠️ SQS queue URL not configured. Set SQS_QUEUE_URL to enable ingestion worker.');
    return;
  }

  logger.info('📤 Enqueuing SQS message:', {
    type: msg.type,
    bucket: msg.bucket,
    key: msg.key,
    itemId: msg.itemId,
    contentType: msg.contentType,
    tenantId: msg.tenantId,
    createdByUserId: msg.createdByUserId
  });

  const command = new SendMessageCommand({
    QueueUrl: SQS_QUEUE_URL,
    MessageBody: JSON.stringify(msg),
    // Standard queue - no FIFO parameters needed
  });

  try {
    const result = await sqsClient.send(command);
    logger.info('✅ SQS message enqueued successfully:', {
      messageId: result.MessageId,
      queueUrl: SQS_QUEUE_URL
    });
  } catch (error) {
    logger.error('❌ Failed to enqueue SQS message:', error);
    throw error;
  }
};

export const receiveIngest = async (max = 5, waitSeconds = 10) => {
  if (!SQS_QUEUE_URL) {
    logger.warn('⚠️ SQS queue URL not configured. Cannot receive messages.');
    return [];
  }

  logger.info(`🔍 Polling SQS queue (max: ${max}, wait: ${waitSeconds}s)...`);

  const command = new ReceiveMessageCommand({
    QueueUrl: SQS_QUEUE_URL,
    MaxNumberOfMessages: max,
    WaitTimeSeconds: waitSeconds,
    VisibilityTimeout: 60,
  });

  try {
    const res = await sqsClient.send(command);
    const messageCount = res.Messages?.length || 0;

    if (messageCount > 0) {
      logger.info(`📨 Received ${messageCount} message(s) from SQS queue`);
      res.Messages?.forEach((msg, index) => {
        logger.info(`  Message ${index + 1}:`, {
          messageId: msg.MessageId,
          receiptHandle: msg.ReceiptHandle?.substring(0, 20) + '...',
          bodyPreview: msg.Body?.substring(0, 100) + (msg.Body && msg.Body.length > 100 ? '...' : '')
        });
      });
    } else {
      logger.info('📭 No messages received from SQS queue');
    }

    return res.Messages || [];
  } catch (error) {
    logger.error('❌ Failed to receive messages from SQS:', error);
    throw error;
  }
};

export const deleteMessage = async (receiptHandle: string) => {
  if (!SQS_QUEUE_URL) {
    logger.warn('⚠️ SQS queue URL not configured. Cannot delete message.');
    return;
  }

  logger.info('🗑️ Deleting SQS message:', {
    receiptHandle: receiptHandle.substring(0, 20) + '...'
  });

  try {
    const command = new DeleteMessageCommand({
      QueueUrl: SQS_QUEUE_URL,
      ReceiptHandle: receiptHandle
    });
    await sqsClient.send(command);
    logger.info('✅ SQS message deleted successfully');
  } catch (error) {
    logger.error('❌ Failed to delete SQS message:', error);
    throw error;
  }
};

/**
 * Get approximate number of messages in the SQS queue (pending documents)
 */
export const getQueueMessageCount = async (): Promise<number> => {
  if (!SQS_QUEUE_URL) {
    logger.warn('⚠️ SQS queue URL not configured. Cannot get queue attributes.');
    return 0;
  }

  try {
    const command = new GetQueueAttributesCommand({
      QueueUrl: SQS_QUEUE_URL,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible']
    });

    const response = await sqsClient.send(command);
    const visible = parseInt(response.Attributes?.ApproximateNumberOfMessages || '0', 10);
    const inFlight = parseInt(response.Attributes?.ApproximateNumberOfMessagesNotVisible || '0', 10);

    // Total pending = visible messages + messages being processed
    const totalPending = visible + inFlight;

    logger.info(`📊 SQS Queue Status: ${visible} visible, ${inFlight} in-flight, ${totalPending} total pending`);

    return totalPending;
  } catch (error) {
    logger.error('❌ Failed to get queue message count:', error);
    return 0;
  }
};
