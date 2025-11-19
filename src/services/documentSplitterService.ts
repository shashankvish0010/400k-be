// services/documentSplitterService.ts - Split documents into page-level chunks for parallel processing
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3Client } from './s3Service';
import { getPdfPageCount } from '../utils/qpdf';
import { AppDataSource } from '../Database/config/database';
import { DocumentProcessingJob, ProcessingStatus, ChunkProgress } from '../Database/models/DocumentProcessingJob';
import { v4 as uuidv4 } from 'uuid';

const BUCKET = process.env.AWS_S3_BUCKET as string;

export interface SplitDocumentOptions {
  bucket?: string;
  key: string;
  itemId?: string;
  tenantId?: string;
  userId?: string;
  pagesPerChunk?: number; // Default: 20 pages per chunk
  requiresOCR?: boolean;
  ocrJobs?: string; // OCR threads (default: '1' for low memory)
  contentType?: string;
  fileSizeBytes?: number;
}

export interface SplitResult {
  success: boolean;
  jobId: string;
  totalChunks: number;
  totalPages: number;
  error?: string;
}

/**
 * Download PDF and get page count using pdf-parse
 * Validates that the file is actually a PDF before attempting to parse
 */
async function getPageCountFromPdf(bucket: string, key: string): Promise<number> {
  // Validate file extension first
  const keyLower = key.toLowerCase();
  if (!keyLower.endsWith('.pdf')) {
    throw new Error(`File ${key} is not a PDF file. Only PDF files can be split.`);
  }
  
  try {
    console.log(`⬇️ Downloading PDF to get page count: s3://${bucket}/${key}`);
    
    const getRes = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const bodyStream: any = getRes.Body;
    
    // Collect all chunks into a buffer
    const chunks: Buffer[] = [];
    
    await new Promise<void>((resolve, reject) => {
      bodyStream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      
      bodyStream.on('error', (error: any) => {
        reject(error);
      });
      
      bodyStream.on('end', () => {
        resolve();
      });
    });
    
    // Validate PDF magic bytes before parsing
    const buffer = Buffer.concat(chunks);
    const pdfHeader = buffer.slice(0, 4).toString();
    if (pdfHeader !== '%PDF') {
      throw new Error(`File ${key} does not appear to be a valid PDF (missing PDF header)`);
    }
    
    // Suppress pdf-parse warnings by temporarily overriding console.warn
    const originalWarn = console.warn;
    console.warn = () => {}; // Suppress warnings
    
    try {
      // Validate PDF buffer before parsing
      if (!buffer || buffer.length === 0) {
        throw new Error('PDF buffer is empty or null');
      }
      
      // Check if buffer starts with PDF header
      const pdfHeader = buffer.subarray(0, 4).toString();
      if (pdfHeader !== '%PDF') {
        throw new Error('Invalid PDF header - buffer may be corrupted');
      }
      
      // Get page count using pdf-parse
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pdfParse = require('pdf-parse');
      
      // Wrap in timeout to prevent hanging on corrupted PDFs
      let parseResolved = false;
      const parsePromise = pdfParse(buffer).then((res: any) => {
        parseResolved = true;
        return res;
      }).catch((err: any) => {
        parseResolved = true;
        throw err;
      });
      
      const timeoutPromise = new Promise((_, reject) => 
        setTimeout(() => {
          if (!parseResolved) {
            reject(new Error('pdf-parse timeout after 30 seconds'));
          }
        }, 30000)
      );
      
      // Wrap Promise.race in try/catch to catch any errors
      let res: any;
      try {
        res = await Promise.race([parsePromise, timeoutPromise]);
      } catch (raceError: any) {
        // Re-throw to be caught by outer catch block
        throw raceError;
      }
      
      const pageCount = res?.numpages || 0;
      
      if (pageCount === 0) {
        throw new Error('PDF has no pages or could not parse page count');
      }
      
      console.log(`📄 Document has ${pageCount} pages`);
      
      return pageCount;
    } catch (parseError: any) {
      // Use general corrupted PDF detection
      const { isCorruptedPdfError, getCorruptedPdfMessage } = await import('../utils/pdfErrorHandler');
      
      if (isCorruptedPdfError(parseError)) {
        const errorMsg = parseError?.message || String(parseError);
        console.warn(`⚠️ PDF has corrupted structure: ${errorMsg.substring(0, 200)}`);
        // Re-throw with CORRUPTED_PDF prefix for consistent error handling
        throw new Error(`CORRUPTED_PDF: Cannot get page count - ${errorMsg.substring(0, 100)}`);
      }
      
      // Re-throw other errors
      throw parseError;
    } finally {
      // Restore console.warn
      console.warn = originalWarn;
    }
    
  } catch (error: any) {
    const errorMsg = error?.message || String(error);
    
    // Check if this is a corrupted PDF error
    try {
      const { isCorruptedPdfError } = await import('../utils/pdfErrorHandler');
      if (isCorruptedPdfError(error)) {
        // Log as warning instead of error since this is expected for corrupted PDFs
        console.warn(`⚠️ Failed to get page count (corrupted PDF): ${errorMsg.substring(0, 200)}`);
        // Return a special error that can be handled gracefully
        throw new Error(`CORRUPTED_PDF: ${errorMsg.substring(0, 200)}`);
      }
    } catch (importError) {
      // If pdfErrorHandler doesn't exist, check error message directly
      if (errorMsg.includes('corrupted') || errorMsg.includes('bad XRef') || errorMsg.includes('FormatError') || errorMsg.includes('Illegal character')) {
        console.warn(`⚠️ Failed to get page count (corrupted PDF): ${errorMsg.substring(0, 200)}`);
        throw new Error(`CORRUPTED_PDF: ${errorMsg.substring(0, 200)}`);
      }
    }
    
    // For non-corrupted PDF errors, log as error
    console.error('❌ Failed to get page count:', errorMsg);
    throw error;
  }
}

/**
 * Split a document into page-level chunks for parallel processing
 * This creates a processing job and enqueues chunk messages to SQS
 * 
 * NOTE: This function ONLY works with PDF files. Other file types should use
 * different processing methods (INGEST_OBJECT for text files, PROCESS_IMAGE for images, etc.)
 */
export async function splitDocumentIntoPageChunks(options: SplitDocumentOptions): Promise<SplitResult> {
  const {
    bucket = BUCKET,
    key,
    itemId,
    tenantId,
    userId,
    pagesPerChunk = 20,
    requiresOCR = false,
    ocrJobs = '1',
    contentType = 'application/pdf',
    fileSizeBytes
  } = options;
  
  const jobId = uuidv4();
  
  console.log('🔪 Starting document splitting:', {
    jobId,
    key,
    pagesPerChunk,
    requiresOCR
  });
  
  // Validate that this is a PDF file
  const keyLower = key.toLowerCase();
  const isPdf = contentType === 'application/pdf' || keyLower.endsWith('.pdf');
  
  if (!isPdf) {
    throw new Error(`Document splitting is only supported for PDF files. File ${key} is of type ${contentType}. Use INGEST_OBJECT for text files, PROCESS_IMAGE for images, etc.`);
  }
  
  // Check file size before processing (200MB limit)
  try {
    const { getS3ObjectSize } = await import('./s3Service');
    const fileSizeBytes = await getS3ObjectSize(key);
    
    if (fileSizeBytes !== null) {
      const fileSizeMB = Math.round(fileSizeBytes / 1024 / 1024);
      console.log(`📊 File size check: ${fileSizeMB}MB for ${key}`);
      
      if (fileSizeMB > 200) {
        console.warn(`⚠️ File exceeds 200MB limit (${fileSizeMB}MB), marking job as LARGEFILE`);
        
        // Create a LARGEFILE job record
        const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
        const largeFileJob = jobRepo.create({
          jobId,
          itemId,
          tenantId,
          userId,
          s3Bucket: bucket,
          s3Key: key,
          status: ProcessingStatus.LARGEFILE,
          totalChunks: 0,
          completedChunks: 0,
          failedChunks: 0,
          totalPages: 0,
          pagesPerChunk,
          errorMessage: `File size (${fileSizeMB}MB) exceeds 200MB processing limit`,
          contentType,
          fileSizeBytes,
          startedAt: new Date(),
          completedAt: new Date()
        });
        
        try {
          await jobRepo.save(largeFileJob);
          console.log(`✅ Created LARGEFILE job record: ${jobId}`);
        } catch (dbError: any) {
          console.error('❌ Failed to save LARGEFILE job record:', dbError.message);
        }
        
        return {
          success: false,
          jobId,
          totalChunks: 0,
          totalPages: 0,
          error: `File size (${fileSizeMB}MB) exceeds 200MB processing limit`
        };
      }
    }
  } catch (sizeCheckError: any) {
    console.warn(`⚠️ Could not check file size, proceeding anyway: ${sizeCheckError.message}`);
    // Continue processing if size check fails
  }
  
  try {
    // Step 1: Get page count (downloads PDF and parses it)
    let totalPages: number;
    try {
      totalPages = await getPageCountFromPdf(bucket, key);
    } catch (pageCountError: any) {
      const errorMsg = pageCountError?.message || String(pageCountError);
      
      // Handle corrupted PDFs gracefully - check for both CORRUPTED_PDF prefix and isCorruptedPdfError
      const { isCorruptedPdfError } = await import('../utils/pdfErrorHandler');
      const isCorrupted = errorMsg.includes('CORRUPTED_PDF') || 
                         errorMsg.includes('PDF is corrupted') ||
                         isCorruptedPdfError(pageCountError);
      
      if (isCorrupted) {
        console.warn(`⚠️ PDF is corrupted, marking job as failed: ${key}`);
        
        // Extract clean error message
        let cleanErrorMsg = errorMsg;
        if (errorMsg.includes('CORRUPTED_PDF:')) {
          cleanErrorMsg = errorMsg.replace('CORRUPTED_PDF:', '').trim();
        } else if (errorMsg.includes('PDF is corrupted:')) {
          cleanErrorMsg = errorMsg.replace('PDF is corrupted:', '').trim();
        }
        
        // Create a failed job record
        const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
        const failedJob = jobRepo.create({
          jobId,
          itemId,
          tenantId,
          userId,
          s3Bucket: bucket,
          s3Key: key,
          status: ProcessingStatus.FAILED,
          totalChunks: 0,
          completedChunks: 0,
          failedChunks: 0,
          totalPages: 0,
          pagesPerChunk,
          errorMessage: `PDF is corrupted: ${cleanErrorMsg.substring(0, 200)}`,
          contentType,
          fileSizeBytes,
          startedAt: new Date(),
          completedAt: new Date()
        });
        
        try {
          await jobRepo.save(failedJob);
          console.log(`✅ Created failed job record for corrupted PDF: ${jobId}`);
        } catch (dbError: any) {
          console.error('❌ Failed to save failed job record:', dbError.message);
        }
        
        return {
          success: false,
          jobId,
          totalChunks: 0,
          totalPages: 0,
          error: `PDF is corrupted: ${cleanErrorMsg.substring(0, 200)}`
        };
      }
      
      // Re-throw other errors
      throw pageCountError;
    }
    
    if (totalPages === 0) {
      throw new Error('Document has no pages');
    }
    
    // Step 2: Calculate chunks
    const totalChunks = Math.ceil(totalPages / pagesPerChunk);
    console.log(`📊 Will create ${totalChunks} chunks (${pagesPerChunk} pages per chunk)`);
    
    // Step 3: Create chunk progress array
    const chunkProgress: ChunkProgress[] = [];
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      const startPage = chunkIndex * pagesPerChunk + 1;
      const endPage = Math.min((chunkIndex + 1) * pagesPerChunk, totalPages);
      
      chunkProgress.push({
        chunkIndex,
        status: 'pending',
        startPage,
        endPage
      });
    }
    
    // Step 4: Create processing job in database (with retry for connection issues)
    const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
    let job: DocumentProcessingJob;
    
    const saveJobWithRetry = async (retries = 3): Promise<void> => {
      for (let i = 0; i < retries; i++) {
        try {
          // Ensure database connection is active
          if (!AppDataSource.isInitialized) {
            await AppDataSource.initialize();
          }
          
          job = jobRepo.create({
            jobId,
            itemId,
            tenantId,
            userId,
            s3Bucket: bucket,
            s3Key: key,
            status: ProcessingStatus.SPLITTING,
            totalChunks,
            completedChunks: 0,
            failedChunks: 0,
            totalPages,
            pagesPerChunk,
            chunkProgress,
            requiresOCR,
            ocrJobs,
            contentType,
            fileSizeBytes,
            startedAt: new Date()
          });
          
          await jobRepo.save(job);
          console.log(`✅ Created processing job: ${jobId}`);
          return;
        } catch (dbError: any) {
          const errorMsg = dbError?.message || String(dbError);
          if (errorMsg.includes('timeout') || errorMsg.includes('Connection terminated') || errorMsg.includes('ECONNRESET')) {
            console.warn(`⚠️ Database connection issue (attempt ${i + 1}/${retries}): ${errorMsg.substring(0, 100)}`);
            if (i < retries - 1) {
              // Wait before retry (exponential backoff)
              await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, i)));
              // Try to reconnect
              try {
                if (AppDataSource.isInitialized) {
                  await AppDataSource.destroy();
                }
                await AppDataSource.initialize();
              } catch (reconnectError) {
                console.warn('⚠️ Failed to reconnect to database, will retry...');
              }
            } else {
              throw new Error(`Database connection failed after ${retries} attempts: ${errorMsg}`);
            }
          } else {
            throw dbError;
          }
        }
      }
    };
    
    await saveJobWithRetry();
    
    // Step 5: Update job status to PROCESSING (with retry)
    const updateJobStatus = async (retries = 3): Promise<void> => {
      for (let i = 0; i < retries; i++) {
        try {
          if (!AppDataSource.isInitialized) {
            await AppDataSource.initialize();
          }
          job.status = ProcessingStatus.PROCESSING;
          await jobRepo.save(job);
          return;
        } catch (dbError: any) {
          const errorMsg = dbError?.message || String(dbError);
          if (errorMsg.includes('timeout') || errorMsg.includes('Connection terminated')) {
            if (i < retries - 1) {
              await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, i)));
              try {
                if (AppDataSource.isInitialized) {
                  await AppDataSource.destroy();
                }
                await AppDataSource.initialize();
                job = await jobRepo.findOne({ where: { jobId } }) || job;
              } catch (reconnectError) {
                // Continue to next retry
              }
            } else {
              console.error(`❌ Failed to update job status after ${retries} attempts`);
            }
          } else {
            throw dbError;
          }
        }
      }
    };
    
    await updateJobStatus();
    
    // Step 6: Process chunks directly (synchronously) instead of enqueueing to SQS
    console.log(`🔄 Processing ${totalChunks} chunks directly...`);
    
    const { processPageChunk } = await import('./pageChunkProcessor');
    
    // Process chunks sequentially to avoid memory issues
    // Note: We don't hold DB connections during chunk processing to prevent timeouts
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      const startPage = chunkIndex * pagesPerChunk + 1;
      const endPage = Math.min((chunkIndex + 1) * pagesPerChunk, totalPages);
      
      console.log(`📄 Processing chunk ${chunkIndex + 1}/${totalChunks} (pages ${startPage}-${endPage})...`);
      
      try {
        // Process chunk (this may take a while - don't hold DB connection)
        const chunkResult = await processPageChunk({
          bucket,
          key,
          jobId,
          chunkIndex,
          startPage,
          endPage,
          itemId,
          tenantId,
          userId,
          requiresOCR,
          ocrJobs,
          contentType
        });
        
        if (chunkResult.success) {
          console.log(`  ✅ Chunk ${chunkIndex + 1}/${totalChunks} processed: ${chunkResult.textLength} chars, ${chunkResult.chunksIndexed} indexed`);
        } else {
          console.warn(`  ⚠️ Chunk ${chunkIndex + 1}/${totalChunks} failed: ${chunkResult.error}`);
        }
      } catch (chunkError: any) {
        console.error(`  ❌ Chunk ${chunkIndex + 1}/${totalChunks} error:`, chunkError.message);
        // Update chunk status to failed (with retry for DB connection issues)
        try {
          await updateChunkProgress(jobId, chunkIndex, 'failed', 0, chunkError.message);
        } catch (dbError: any) {
          console.warn(`  ⚠️ Failed to update chunk progress in DB: ${dbError.message}`);
          // Continue processing - DB update is not critical
        }
      }
    }
    
    // Step 7: Check final job status (with retry for DB connection issues)
    const updateFinalJobStatus = async (retries = 3): Promise<void> => {
      for (let i = 0; i < retries; i++) {
        try {
          if (!AppDataSource.isInitialized) {
            await AppDataSource.initialize();
          }
          
          const finalJob = await jobRepo.findOne({ where: { jobId } });
          if (finalJob) {
            const completedChunks = finalJob.completedChunks || 0;
            const failedChunks = finalJob.failedChunks || 0;
            
            if (failedChunks === totalChunks) {
              finalJob.status = ProcessingStatus.FAILED;
              finalJob.errorMessage = 'All chunks failed';
            } else if (completedChunks === totalChunks) {
              finalJob.status = ProcessingStatus.COMPLETED;
            } else {
              finalJob.status = ProcessingStatus.COMPLETED;
              finalJob.errorMessage = `Completed with ${failedChunks} failed chunks`;
            }
            
            finalJob.completedAt = new Date();
            if (finalJob.startedAt) {
              finalJob.processingTimeSeconds = Math.round((finalJob.completedAt.getTime() - finalJob.startedAt.getTime()) / 1000);
            }
            await jobRepo.save(finalJob);
            console.log(`✅ Final job status updated: ${finalJob.status}`);
            return;
          }
        } catch (dbError: any) {
          const errorMsg = dbError?.message || String(dbError);
          if ((errorMsg.includes('timeout') || errorMsg.includes('Connection terminated')) && i < retries - 1) {
            console.warn(`⚠️ Database connection issue updating final status (attempt ${i + 1}/${retries})`);
            await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, i)));
            try {
              if (AppDataSource.isInitialized) {
                await AppDataSource.destroy();
              }
              await AppDataSource.initialize();
            } catch (reconnectError) {
              // Continue to next retry
            }
          } else {
            console.error(`❌ Failed to update final job status: ${errorMsg}`);
            // Don't throw - job processing is complete even if status update fails
            return;
          }
        }
      }
    };
    
    await updateFinalJobStatus();
    
    console.log(`🎉 Document processing completed: ${totalChunks} chunks processed`);
    
    return {
      success: true,
      jobId,
      totalChunks,
      totalPages
    };
    
  } catch (error: any) {
    console.error('❌ Document splitting failed:', error);
    
    // Update job status to FAILED if it was created
    try {
      const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
      const job = await jobRepo.findOne({ where: { jobId } });
      if (job) {
        job.status = ProcessingStatus.FAILED;
        job.errorMessage = error.message;
        await jobRepo.save(job);
      }
    } catch (updateError) {
      console.error('❌ Failed to update job status:', updateError);
    }
    
    return {
      success: false,
      jobId,
      totalChunks: 0,
      totalPages: 0,
      error: error.message
    };
  }
}

/**
 * Update chunk progress in the processing job
 */
export async function updateChunkProgress(
  jobId: string,
  chunkIndex: number,
  status: 'processing' | 'completed' | 'failed',
  textLength?: number,
  error?: string
): Promise<void> {
  try {
    const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
    const job = await jobRepo.findOne({ where: { jobId } });
    
    if (!job) {
      console.warn(`⚠️ Job ${jobId} not found for chunk progress update`);
      return;
    }
    
    // Update chunk progress
    if (job.chunkProgress && job.chunkProgress[chunkIndex]) {
      job.chunkProgress[chunkIndex].status = status;
      if (textLength !== undefined) {
        job.chunkProgress[chunkIndex].textLength = textLength;
      }
      if (error) {
        job.chunkProgress[chunkIndex].error = error;
      }
      if (status === 'completed' || status === 'failed') {
        job.chunkProgress[chunkIndex].completedAt = new Date().toISOString();
      }
    }
    
    // Update counters
    if (status === 'completed') {
      job.completedChunks += 1;
    } else if (status === 'failed') {
      job.failedChunks += 1;
    }
    
    // Check if all chunks are done
    const totalProcessed = job.completedChunks + job.failedChunks;
    if (totalProcessed === job.totalChunks) {
      if (job.failedChunks === 0) {
        job.status = ProcessingStatus.AGGREGATING;
        console.log(`✅ All chunks completed for job ${jobId}, ready for aggregation`);
      } else if (job.failedChunks === job.totalChunks) {
        job.status = ProcessingStatus.FAILED;
        job.errorMessage = 'All chunks failed';
        console.error(`❌ All chunks failed for job ${jobId}`);
      } else {
        job.status = ProcessingStatus.COMPLETED;
        job.errorMessage = `Completed with ${job.failedChunks} failed chunks`;
        console.warn(`⚠️ Job ${jobId} completed with ${job.failedChunks} failed chunks`);
      }
      
      job.completedAt = new Date();
      if (job.startedAt) {
        job.processingTimeSeconds = Math.round((job.completedAt.getTime() - job.startedAt.getTime()) / 1000);
      }
    }
    
    await jobRepo.save(job);
    
    console.log(`📊 Job ${jobId} progress: ${job.completedChunks}/${job.totalChunks} completed, ${job.failedChunks} failed`);
    
  } catch (error) {
    console.error('❌ Failed to update chunk progress:', error);
  }
}

/**
 * Get processing job status
 */
export async function getProcessingJobStatus(jobId: string): Promise<DocumentProcessingJob | null> {
  try {
    const jobRepo = AppDataSource.getRepository(DocumentProcessingJob);
    return await jobRepo.findOne({ where: { jobId } });
  } catch (error) {
    console.error('❌ Failed to get job status:', error);
    return null;
  }
}

