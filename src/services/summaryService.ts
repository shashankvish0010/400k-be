import { AppDataSource } from '../Database/config/database';
import { UploadItem } from '../Database/models/UploadItem';
import { aiService } from './aiService';
import { extractText } from './textExtractors';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSummaryPrompt, getChunkSummaryPrompt, getCombinedSummaryPrompt } from '../prompts/summaryPrompts';
import logger from '../utils/logger';

const s3Client = new S3Client({
  region: process.env.AWS_REGION as string,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
  },
});

export class SummaryService {
  /**
   * Process document from buffer (for direct file uploads)
   */
  static async processDocumentFromBuffer(
    uploadItemId: string, 
    fileBuffer: Buffer, 
    contentType: string, 
    fileName: string
  ): Promise<void> {
    const uploadItemRepository = AppDataSource.getRepository(UploadItem);
    
    try {
      logger.info(`📄 Starting document summarization for: ${fileName}`);

      // Update status to processing
      await uploadItemRepository.update(uploadItemId, {
        summaryStatus: 'processing',
        summaryError: null,
        summaryUpdatedAt: new Date()
      });

      // Extract text from the document
      logger.info(`🔍 Extracting text from ${contentType} file...`);
      
      const extractResult = await extractText(fileBuffer, contentType, fileName);
      
      if (!extractResult.text || extractResult.text.trim().length === 0) {
        throw new Error('Could not extract text from the document. The file might be corrupted or in an unsupported format.');
      }

      logger.info(`✅ Extracted ${extractResult.text.length} characters of text`);

      // Generate summary using AI service
      logger.info(`🤖 Generating summary using AI...`);
      const summary = await this.generateSummary(extractResult.text, fileName);

      logger.info(`✅ Summary generated successfully (${summary.length} characters)`);

      // Update the database with the summary
      await uploadItemRepository.update(uploadItemId, {
        summary: summary,
        summaryStatus: 'completed',
        summaryError: null,
        summaryUpdatedAt: new Date()
      });

    } catch (error: any) {
      logger.error('Document summarization error:', error);
      await uploadItemRepository.update(uploadItemId, {
        summaryStatus: 'failed',
        summaryError: error.message,
        summaryUpdatedAt: new Date()
      });
    }
  }

  /**
   * Start asynchronous summarization process
   */
  static async startSummarization(uploadItemId: string): Promise<void> {
    const uploadItemRepository = AppDataSource.getRepository(UploadItem);
    
    try {
      // Update status to processing
      await uploadItemRepository.update(uploadItemId, {
        summaryStatus: 'processing',
        summaryError: null
      });

      // Get the upload item
      const uploadItem = await uploadItemRepository.findOne({
        where: { id: uploadItemId }
      });

      if (!uploadItem) {
        throw new Error('Upload item not found');
      }

      // Process the document asynchronously
      this.processDocumentSummary(uploadItem).catch(async (error) => {
        logger.error('Summary processing error:', error);
        await uploadItemRepository.update(uploadItemId, {
          summaryStatus: 'failed',
          summaryError: error.message,
          summaryUpdatedAt: new Date()
        });
      });

    } catch (error: any) {
      logger.error('Error starting summarization:', error);
      await uploadItemRepository.update(uploadItemId, {
        summaryStatus: 'failed',
        summaryError: error.message,
        summaryUpdatedAt: new Date()
      });
    }
  }

  /**
   * Process document summary asynchronously
   */
  private static async processDocumentSummary(uploadItem: UploadItem): Promise<void> {
    const uploadItemRepository = AppDataSource.getRepository(UploadItem);
    
    try {
      logger.info(`📄 Starting document summarization for: ${uploadItem.originalFileName}`);

      // Get the file from S3
      const getObjectCommand = new GetObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET as string,
        Key: uploadItem.objectKey
      });

      let s3Response;
      try {
        s3Response = await s3Client.send(getObjectCommand);
      } catch (s3Error: any) {
        if (s3Error.name === 'NoSuchKey') {
          throw new Error(`File not found in S3: ${uploadItem.objectKey}`);
        }
        throw s3Error;
      }
      
      if (!s3Response.Body) {
        throw new Error('File not found in S3');
      }

      // Convert stream to buffer
      const chunks: Buffer[] = [];
      for await (const chunk of s3Response.Body as any) {
        chunks.push(chunk);
      }
      const fileBuffer = Buffer.concat(chunks);

      // Extract text from the document
      const contentType = s3Response.ContentType || 'application/pdf';
      logger.info(`🔍 Extracting text from ${contentType} file...`);
      
      const extractResult = await extractText(fileBuffer, contentType, uploadItem.originalFileName);
      
      if (!extractResult.text || extractResult.text.trim().length === 0) {
        throw new Error('Could not extract text from the document. The file might be corrupted or in an unsupported format.');
      }

      logger.info(`✅ Extracted ${extractResult.text.length} characters of text`);

      // Generate summary using AI service
      logger.info(`🤖 Generating summary using AI...`);
      const summary = await this.generateSummary(extractResult.text, uploadItem.originalFileName);

      logger.info(`✅ Summary generated successfully (${summary.length} characters)`);

      // Update the database with the summary
      await uploadItemRepository.update(uploadItem.id, {
        summary: summary,
        summaryStatus: 'completed',
        summaryError: null,
        summaryUpdatedAt: new Date()
      });

    } catch (error: any) {
      logger.error('Document summarization error:', error);
      await uploadItemRepository.update(uploadItem.id, {
        summaryStatus: 'failed',
        summaryError: error.message,
        summaryUpdatedAt: new Date()
      });
    }
  }

  /**
   * Generate summary for text content
   */
  private static async generateSummary(text: string, fileName: string): Promise<string> {
    const CHUNK_SIZE = 8000;
    const OVERLAP = 200;

    if (text.length <= CHUNK_SIZE) {
      // Small text - summarize directly
      const summaryPrompt = getSummaryPrompt(fileName, text);

      const summaryResponse = await aiService.chat([
        { role: 'user', content: summaryPrompt }
      ], {
        maxTokens: 1000,
        temperature: 0.3
      });

      return summaryResponse.text;
    } else {
      // Large text - chunk and summarize
      logger.info(`📦 Document is large (${text.length} chars), chunking for processing...`);
      
      const chunks = [];
      for (let i = 0; i < text.length; i += CHUNK_SIZE - OVERLAP) {
        const chunk = text.slice(i, i + CHUNK_SIZE);
        chunks.push(chunk);
      }
      
      logger.info(`📊 Chunking details:`, {
        textLength: text.length,
        chunkSize: CHUNK_SIZE,
        overlap: OVERLAP,
        stepSize: CHUNK_SIZE - OVERLAP,
        calculatedChunks: Math.ceil(text.length / (CHUNK_SIZE - OVERLAP)),
        actualChunks: chunks.length,
        chunkSizes: chunks.map(c => c.length)
      });
      
      // Summarize each chunk
      const chunkSummaries = [];
      for (let i = 0; i < chunks.length; i++) {
        logger.info(`🔄 Processing chunk ${i + 1}/${chunks.length}...`);
        
        const chunkPrompt = getChunkSummaryPrompt(fileName, chunks[i]);

        const chunkResponse = await aiService.chat([
          { role: 'user', content: chunkPrompt }
        ], {
          maxTokens: 500,
          temperature: 0.3
        });

        chunkSummaries.push(chunkResponse.text);
      }

      // Combine chunk summaries
      const combinedPrompt = getCombinedSummaryPrompt(chunkSummaries);

      const combinedResponse = await aiService.chat([
        { role: 'user', content: combinedPrompt }
      ], {
        maxTokens: 1000,
        temperature: 0.3
      });

      return combinedResponse.text;
    }
  }

  /**
   * Get summary for a specific upload item
   */
  static async getSummary(uploadItemId: string): Promise<{
    summary: string | null;
    status: string;
    error: string | null;
    updatedAt: Date | null;
  } | null> {
    const uploadItemRepository = AppDataSource.getRepository(UploadItem);
    
    const uploadItem = await uploadItemRepository.findOne({
      where: { id: uploadItemId },
      select: ['summary', 'summaryStatus', 'summaryError', 'summaryUpdatedAt']
    });

    if (!uploadItem) {
      return null;
    }

    return {
      summary: uploadItem.summary,
      status: uploadItem.summaryStatus,
      error: uploadItem.summaryError,
      updatedAt: uploadItem.summaryUpdatedAt
    };
  }

  /**
   * Get summaries for user's documents
   */
  static async getUserSummaries(userId: string): Promise<Array<{
    id: string;
    fileName: string;
    summary: string | null;
    status: string;
    error: string | null;
    updatedAt: Date | null;
  }>> {
    try {
      const uploadItemRepository = AppDataSource.getRepository(UploadItem);
      
      const uploadItems = await uploadItemRepository
        .createQueryBuilder('item')
        .leftJoin('item.batch', 'batch')
        .where('batch.createdByUserId = :userId', { userId })
        .select([
          'item.id',
          'item.originalFileName',
          'item.summary',
          'item.summaryStatus',
          'item.summaryError',
          'item.summaryUpdatedAt'
        ])
        .orderBy('item.summaryUpdatedAt', 'DESC')
        .getMany();

      return uploadItems.map(item => ({
        id: item.id,
        fileName: item.originalFileName,
        summary: item.summary,
        status: item.summaryStatus,
        error: item.summaryError,
        updatedAt: item.summaryUpdatedAt
      }));
    } catch (error) {
      logger.error('Error fetching user summaries:', error);
      // Return empty array instead of throwing error for first-time users
      return [];
    }
  }
}
