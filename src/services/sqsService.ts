import { SQSClient, SendMessageCommand, ReceiveMessageCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';

const SQS_REGION = (process.env.AWS_REGION as string) || (process.env.SQS_REGION as string);
const SQS_QUEUE_URL = process.env.SQS_QUEUE_URL as string;

if (!SQS_QUEUE_URL) {
  // eslint-disable-next-line no-console
  console.warn('SQS queue URL not configured. Set SQS_QUEUE_URL to enable ingestion worker.');
}

export const sqsClient = new SQSClient({
  region: SQS_REGION,
  credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY ? {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
  } : undefined,
});

export interface IngestMessageBody {
  type: 'INGEST_OBJECT';
  bucket: string;
  key: string;
  itemId?: string;
  contentType?: string;
  tenantId?: string;
  createdByUserId?: string | null;
}

export const enqueueIngest = async (msg: IngestMessageBody): Promise<void> => {
  if (!SQS_QUEUE_URL) return;
  const command = new SendMessageCommand({
    QueueUrl: SQS_QUEUE_URL,
    MessageBody: JSON.stringify(msg),
    // Best-effort deduplication when FIFO is used; ignored by Standard queues
    MessageGroupId: msg.tenantId || 'default',
    MessageDeduplicationId: `${msg.key}:${msg.itemId || ''}`.slice(0, 128),
  } as any);
  await sqsClient.send(command);
};

export const receiveIngest = async (max = 5, waitSeconds = 10) => {
  if (!SQS_QUEUE_URL) return [];
  const command = new ReceiveMessageCommand({
    QueueUrl: SQS_QUEUE_URL,
    MaxNumberOfMessages: max,
    WaitTimeSeconds: waitSeconds,
    VisibilityTimeout: 60,
  });
  const res = await sqsClient.send(command);
  return res.Messages || [];
};

export const deleteMessage = async (receiptHandle: string) => {
  if (!SQS_QUEUE_URL) return;
  const command = new DeleteMessageCommand({ QueueUrl: SQS_QUEUE_URL, ReceiptHandle: receiptHandle });
  await sqsClient.send(command);
};
