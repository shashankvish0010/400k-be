import axios from 'axios';
import FormData from 'form-data';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import logger from '../utils/logger';
import { ocrJobTracker } from './ocrJobTracker';

const API_BASE = process.env.OCR_API_BASE || ' https://api.aizenocr.com';
const API_TOKEN = process.env.OCR_API_TOKEN || '';

interface JobResponse {
  job_id?: string;
  status?: 'processing' | 'completed' | 'failed' | 'queued' | 'success' | 'started';
  type?: 'image' | 'pdf';
  file_size?: number;
  ready?: boolean;
  success?: boolean;
  successful?: boolean;
  text?: string; // For images, text may be in status response
  lines?: any[]; // For images
  cached?: boolean;
  failed?: boolean;
  filename?: string;
  // Nested response structure
  data?: {
    job_id: string;
    status: 'processing' | 'completed' | 'failed' | 'queued' | 'success' | 'started';
    type?: 'image' | 'pdf';
    file_size?: number;
    chunk_size?: number;
    filename?: string;
    max_pages?: number;
    message?: string;
    processing_dpi?: number;
    strategy?: string;
    ready?: boolean;
    success?: boolean;
    successful?: boolean;
    text?: string; // For images, text may be in status response
    lines?: any[]; // For images
    cached?: boolean;
    failed?: boolean;
  };
  message?: string;
  status_code?: number;
  timestamp?: string;
}

interface OCRImageResult {
  text: string;
  status: 'completed';
}

interface OCRPdfResult {
  full_text: string;
  pages: Array<{
    page_number: number;
    text: string;
    text_pages?: number;
    image_pages?: number;
  }>;
  status: 'completed';
  text_pages?: number;
  image_pages?: number;
}

type JobResult = OCRImageResult | OCRPdfResult;

/**
 * Upload image to OCR API and get job ID
 */
async function uploadImage(filePath: string): Promise<string> {
  const formData = new FormData();
  const stream = fsSync.createReadStream(filePath);

  formData.append('file', stream, {
    filename: path.basename(filePath),
    contentType: 'image/jpeg', // Default, API should detect
  });

  try {
    const response = await axios.post<JobResponse>(
      `${API_BASE}/ocr/image`,
      formData,
      {
        headers: {
          ...formData.getHeaders(),
          'X-Auth-Token': API_TOKEN,
        },
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      }
    );

    logger.info('📥 OCR API Image Upload Response:', {
      status: response.status,
      statusText: response.statusText,
      data: response.data,
      headers: response.headers
    });

    // Handle nested response structure: data.data.job_id or data.job_id
    const jobId = response.data?.data?.job_id || response.data?.job_id;

    if (!jobId) {
      logger.error('❌ OCR API response missing job_id:', response.data);
      throw new Error(`OCR API did not return a job_id. Response: ${JSON.stringify(response.data)}`);
    }

    return jobId;
  } catch (error: any) {
    logger.error('❌ OCR API Image Upload Error:', {
      message: error.message,
      response: error.response ? {
        status: error.response.status,
        statusText: error.response.statusText,
        data: error.response.data,
        headers: error.response.headers
      } : null,
      stack: error.stack
    });
    throw new Error(`Failed to upload image to OCR API: ${error.message}${error.response ? ` (Status: ${error.response.status}, Data: ${JSON.stringify(error.response.data)})` : ''}`);
  }
}

/**
 * Upload PDF to OCR API with hybrid-extract and get job ID
 */
async function uploadPdf(filePath: string, dpi: number = 300): Promise<string> {
  const formData = new FormData();
  const stream = fsSync.createReadStream(filePath);

  formData.append('file', stream, {
    filename: path.basename(filePath),
    contentType: 'application/pdf',
  });
  formData.append('dpi', dpi.toString());
  formData.append('chunk_size', '50');

  try {
    const response = await axios.post<JobResponse>(
      `${API_BASE}/pdf/hybrid-extract`,
      formData,
      {
        headers: {
          ...formData.getHeaders(),
          'X-Auth-Token': API_TOKEN,
        },
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      }
    );

    logger.info('📥 OCR API PDF Upload Response:', {
      status: response.status,
      statusText: response.statusText,
      data: response.data,
      headers: response.headers
    });

    // Handle nested response structure: data.data.job_id or data.job_id
    const jobId = response.data?.data?.job_id || response.data?.job_id;

    if (!jobId) {
      logger.error('❌ OCR API response missing job_id:', response.data);
      throw new Error(`OCR API did not return a job_id. Response: ${JSON.stringify(response.data)}`);
    }

    return jobId;
  } catch (error: any) {
    logger.error('❌ OCR API PDF Upload Error:', {
      message: error.message,
      response: error.response ? {
        status: error.response.status,
        statusText: error.response.statusText,
        data: error.response.data,
        headers: error.response.headers
      } : null,
      stack: error.stack
    });
    throw new Error(`Failed to upload PDF to OCR API: ${error.message}${error.response ? ` (Status: ${error.response.status}, Data: ${JSON.stringify(error.response.data)})` : ''}`);
  }
}

/**
 * Poll for job result - polls indefinitely until job completes or fails
 */
async function pollJobResult(
  jobId: string,
  type: 'ocr' | 'pdf',
  pollInterval: number = 10000
): Promise<JobResult> {
  const endpoint = type === 'pdf' ? 'pdf' : 'ocr';

  logger.info(`🔄 Starting to poll for job ${jobId} (type: ${type}, interval: ${pollInterval}ms) - will poll indefinitely until completion`);

  let attempt = 0;

  while (true) {
    attempt++;
    try {
      logger.info(`⏳ Polling job ${jobId} - Attempt ${attempt}...`);

      const { data: statusData } = await axios.get<JobResponse>(
        `${API_BASE}/${endpoint}/job/${jobId}`,
        {
          headers: {
            'X-Auth-Token': API_TOKEN,
          },
        }
      );

      // Handle nested response structure: data.data.status or data.status
      const actualStatus = statusData.data?.status || statusData.status;
      const actualData = statusData.data || statusData;
      const isReady = actualData?.ready || statusData?.ready || false;
      const hasSuccessFlag = actualData?.success || statusData?.success || actualData?.successful || statusData?.successful;
      const isSuccess = actualStatus === 'success' || actualStatus === 'completed' || (isReady && hasSuccessFlag);

      logger.info(`📊 Job ${jobId} status: ${actualStatus}`, {
        attempt: attempt,
        status: actualStatus,
        ready: isReady,
        hasSuccessFlag,
        isSuccess,
        response: statusData
      });

      // Check if job is completed/successful
      if (isSuccess) {
        logger.info(`✅ Job ${jobId} completed! Extracting result...`);

        // For images, text might be directly in the status response
        if (type === 'ocr' && actualData?.text) {
          logger.info(`📥 OCR API Result (from status response) for job ${jobId}:`, {
            textLength: actualData.text.length,
            textPreview: actualData.text.substring(0, 200) + (actualData.text.length > 200 ? '...' : '')
          });

          return {
            text: actualData.text,
            status: 'completed'
          } as OCRImageResult;
        }

        // For PDFs or if text not in status, fetch from result endpoint
        logger.info(`📥 Fetching result from /result endpoint for job ${jobId}...`);
        const { data: resultResponse } = await axios.get<any>(
          `${API_BASE}/${endpoint}/job/${jobId}/result`,
          {
            headers: {
              'X-Auth-Token': API_TOKEN,
            },
          }
        );

        logger.info(`📥 OCR API Result Response for job ${jobId}:`, {
          status: resultResponse?.status,
          data: resultResponse
        });

        // Handle nested response structure: resultResponse.data or resultResponse
        const resultData = resultResponse?.data || resultResponse;

        // For images, if text is in resultData directly
        if (type === 'ocr' && resultData?.text) {
          return {
            text: resultData.text,
            status: 'completed'
          } as OCRImageResult;
        }

        logger.info(`✅ Retrieved result for job ${jobId}`);
        return resultData;
      }

      if (actualStatus === 'failed') {
        throw new Error(`Job ${jobId} failed`);
      }

      // Still processing (queued, processing, started, etc.), wait before next poll
      logger.info(`⏸️ Job ${jobId} still ${actualStatus}, waiting ${pollInterval}ms before next poll...`);
      await new Promise(resolve => setTimeout(resolve, pollInterval));

    } catch (error: any) {
      logger.error(`❌ Error polling job ${jobId} (attempt ${attempt}):`, {
        message: error.message,
        response: error.response ? {
          status: error.response.status,
          statusText: error.response.statusText,
          data: error.response.data
        } : null
      });

      if (error.response?.status === 404) {
        throw new Error(`Job ${jobId} not found`);
      }
      if (error.message?.includes('failed')) {
        throw error;
      }
      // Retry on network errors - wait and continue polling
      logger.info(`🔄 Retrying job ${jobId} after ${pollInterval}ms...`);
      await new Promise(resolve => setTimeout(resolve, pollInterval));
      continue;
    }
  }
}

/**
 * Process image with OCR API
 * Returns extracted text
 * Deletes file immediately after upload
 * @param filePath - Path to the image file
 * @param ourJobId - Optional Redis job ID for status tracking
 * @param s3Key - Optional S3 key for tracking
 */
export async function ocrImage(filePath: string, ourJobId?: string, s3Key?: string): Promise<string> {
  logger.info(`📤 Uploading image to OCR API: ${filePath}${ourJobId ? ` (job: ${ourJobId})` : ''}`);

  const aizenJobId = await uploadImage(filePath);
  logger.info(`✅ Image uploaded, AizenOCR job ID: ${aizenJobId}`);

  // Get file size before deletion
  let fileSizeBytes = 0;
  try {
    const stats = await fs.stat(filePath);
    fileSizeBytes = stats.size;
  } catch (e) {
    // Ignore if file doesn't exist
  }

  // Register with tracker for async polling if ourJobId provided
  if (ourJobId) {
    ocrJobTracker.addJob(aizenJobId, filePath, 'image', s3Key || filePath, fileSizeBytes, ourJobId);
    logger.info(`📝 Registered OCR job ${aizenJobId} with tracker for async polling`);
  }

  // Delete file immediately after upload
  try {
    await fs.unlink(filePath);
    logger.info(`🗑️ Deleted image file immediately after upload: ${filePath}`);
  } catch (cleanupError: any) {
    logger.warn(`⚠️ Could not delete image file after upload: ${cleanupError.message}`);
  }

  // Poll for result synchronously (blocking)
  const result = await pollJobResult(aizenJobId, 'ocr');

  if (result.status === 'completed' && 'text' in result) {
    return result.text;
  }

  throw new Error('OCR job completed but no text found');
}

/**
 * Process PDF with OCR API and return the full structured result (including pages)
 */
export async function ocrPdfFull(filePath: string, dpi: number = 300, ourJobId?: string, s3Key?: string): Promise<OCRPdfResult> {
  logger.info(`📤 Uploading PDF to OCR API for structured result: ${filePath}${ourJobId ? ` (job: ${ourJobId})` : ''}`);

  const aizenJobId = await uploadPdf(filePath, dpi);
  logger.info(`✅ PDF uploaded, AizenOCR job ID: ${aizenJobId}`);

  // Get file size before deletion
  let fileSizeBytes = 0;
  try {
    const stats = await fs.stat(filePath);
    fileSizeBytes = stats.size;
  } catch (e) {
    // Ignore if file doesn't exist
  }

  // Register with tracker
  if (ourJobId) {
    ocrJobTracker.addJob(aizenJobId, filePath, 'pdf', s3Key || filePath, fileSizeBytes, ourJobId);
  }

  // Delete file immediately after upload
  try {
    await fs.unlink(filePath);
  } catch (cleanupError: any) {
    logger.warn(`⚠️ Could not delete PDF file after upload: ${cleanupError.message}`);
  }

  const result = await pollJobResult(aizenJobId, 'pdf');

  if (result.status === 'completed' && 'pages' in result) {
    return result as OCRPdfResult;
  }

  throw new Error('PDF OCR job completed but result is missing page data');
}

/**
 * Process PDF with OCR API using hybrid-extract
 * Returns extracted text from all pages
 * Deletes file immediately after upload
 * @param filePath - Path to the PDF file
 * @param dpi - DPI for OCR processing (default: 300)
 * @param ourJobId - Optional Redis job ID for status tracking
 * @param s3Key - Optional S3 key for tracking
 */
export async function ocrPdf(filePath: string, dpi: number = 300, ourJobId?: string, s3Key?: string): Promise<string> {
  const result = await ocrPdfFull(filePath, dpi, ourJobId, s3Key);
  
  // Extract text from all pages
  const allText = result.pages
    .sort((a, b) => a.page_number - b.page_number)
    .map(page => page.text)
    .join('\n\n');

  return allText || result.full_text || '';
}

/**
 * Upload file and return job ID (for async processing)
 */
export async function uploadImageForAsync(filePath: string): Promise<string> {
  return await uploadImage(filePath);
}

export async function uploadPdfForAsync(filePath: string, dpi: number = 300): Promise<string> {
  return await uploadPdf(filePath, dpi);
}

/**
 * Poll for job result (for async processing)
 */
export async function getJobResult(
  jobId: string,
  type: 'ocr' | 'pdf'
): Promise<JobResult> {
  return await pollJobResult(jobId, type);
}

