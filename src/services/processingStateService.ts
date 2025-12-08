import { AppDataSource } from '../Database/config/database';
import { QueryProcessingState, ProcessingStatus } from '../Database/models/QueryProcessingState';
import { User } from '../Database/models/User';
import { ChatSession } from '../Database/models/ChatSession';
import logger from '../utils/logger';

/**
 * User-friendly status messages that don't expose backend architecture
 */
const STATUS_MESSAGES: Record<ProcessingStatus, string> = {
  pending: 'Starting...',
  analyzing: 'Understanding your question',
  searching: 'Searching relevant documents',
  processing: 'Processing information',
  generating: 'Generating response',
  completed: 'Response ready',
  failed: 'Something went wrong. Please try again.',
};

/**
 * Create a new processing state record
 */
export async function createProcessingState(
  userId: string,
  message: string,
  sessionId?: string,
  conversationContext?: any,
  searchOptions?: any
): Promise<QueryProcessingState> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  const userRepo = AppDataSource.getRepository(User);
  
  const user = await userRepo.findOne({ where: { id: userId } });
  if (!user) {
    throw new Error('User not found');
  }

  let session: ChatSession | undefined;
  if (sessionId) {
    const sessionRepo = AppDataSource.getRepository(ChatSession);
    const foundSession = await sessionRepo.findOne({ where: { id: sessionId } });
    session = foundSession || undefined;
  }

  const processingState = processingRepo.create({
    user,
    session: session || undefined,
    status: 'pending',
    currentStepMessage: STATUS_MESSAGES.pending,
    progressPercentage: 0,
    rawQuery: message,
    conversationContext,
    searchOptions,
    startedAt: new Date(),
  });

  const saved = await processingRepo.save(processingState);
  logger.info(`Created processing state: ${saved.id} for user: ${userId}`);
  
  return saved;
}

/**
 * Update processing state with new status and message
 */
export async function updateProcessingState(
  processingId: string,
  status: ProcessingStatus,
  message?: string,
  progressPercentage?: number,
  metadata?: any
): Promise<QueryProcessingState> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  
  const processing = await processingRepo.findOne({ where: { id: processingId } });
  if (!processing) {
    throw new Error(`Processing state not found: ${processingId}`);
  }

  processing.status = status;
  processing.currentStepMessage = message || STATUS_MESSAGES[status];
  
  if (progressPercentage !== undefined) {
    processing.progressPercentage = Math.max(0, Math.min(100, progressPercentage));
  }

  if (metadata) {
    processing.metadata = {
      ...processing.metadata,
      ...metadata,
    };
  }

  processing.updatedAt = new Date();
  
  const updated = await processingRepo.save(processing);
  logger.debug(`Updated processing state ${processingId}: ${status} - ${updated.currentStepMessage}`);
  
  return updated;
}

/**
 * Get current processing state
 */
export async function getProcessingState(processingId: string): Promise<QueryProcessingState | null> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  
  return await processingRepo.findOne({
    where: { id: processingId },
    relations: ['user', 'session'],
  });
}

/**
 * Mark processing as completed with response
 */
export async function completeProcessingState(
  processingId: string,
  response: any,
  metadata?: any
): Promise<QueryProcessingState> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  
  const processing = await processingRepo.findOne({ where: { id: processingId } });
  if (!processing) {
    throw new Error(`Processing state not found: ${processingId}`);
  }

  processing.status = 'completed';
  processing.currentStepMessage = STATUS_MESSAGES.completed;
  processing.progressPercentage = 100;
  processing.response = response;
  processing.completedAt = new Date();

  if (metadata) {
    processing.metadata = {
      ...processing.metadata,
      ...metadata,
      processingTime: processing.completedAt.getTime() - (processing.startedAt?.getTime() || processing.createdAt.getTime()),
    };
  } else {
    processing.metadata = {
      ...processing.metadata,
      processingTime: processing.completedAt.getTime() - (processing.startedAt?.getTime() || processing.createdAt.getTime()),
    };
  }

  const completed = await processingRepo.save(processing);
  logger.info(`Completed processing state: ${processingId}`);
  
  return completed;
}

/**
 * Mark processing as failed with error message
 */
export async function failProcessingState(
  processingId: string,
  error: Error | string,
  metadata?: any
): Promise<QueryProcessingState> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  
  const processing = await processingRepo.findOne({ where: { id: processingId } });
  if (!processing) {
    throw new Error(`Processing state not found: ${processingId}`);
  }

  processing.status = 'failed';
  processing.currentStepMessage = STATUS_MESSAGES.failed;
  processing.errorMessage = typeof error === 'string' ? error : error.message;
  processing.completedAt = new Date();

  if (metadata) {
    processing.metadata = {
      ...processing.metadata,
      ...metadata,
    };
  }

  const failed = await processingRepo.save(processing);
  logger.error(`Failed processing state: ${processingId} - ${processing.errorMessage}`);
  
  return failed;
}

/**
 * Update query spec in processing state
 */
export async function updateQuerySpec(
  processingId: string,
  querySpec: any
): Promise<QueryProcessingState> {
  const processingRepo = AppDataSource.getRepository(QueryProcessingState);
  
  const processing = await processingRepo.findOne({ where: { id: processingId } });
  if (!processing) {
    throw new Error(`Processing state not found: ${processingId}`);
  }

  processing.querySpec = querySpec;
  processing.updatedAt = new Date();
  
  return await processingRepo.save(processing);
}

/**
 * Get user-friendly message for a status
 */
export function getStatusMessage(status: ProcessingStatus): string {
  return STATUS_MESSAGES[status];
}

