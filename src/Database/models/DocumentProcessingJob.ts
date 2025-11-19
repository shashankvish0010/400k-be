import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

export enum ProcessingStatus {
  PENDING = 'pending',
  SPLITTING = 'splitting',
  PROCESSING = 'processing',
  AGGREGATING = 'aggregating',
  COMPLETED = 'completed',
  FAILED = 'failed',
  LARGEFILE = 'largefile' // File exceeds 200MB limit
}

export interface ChunkProgress {
  chunkIndex: number;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  startPage: number;
  endPage: number;
  textLength?: number;
  error?: string;
  completedAt?: string;
}

@Entity('document_processing_jobs')
export class DocumentProcessingJob {
  @PrimaryColumn('varchar', { length: 255 })
  jobId!: string; // UUID for the job

  @Column('varchar', { length: 255, nullable: true })
  @Index()
  itemId?: string; // Reference to UploadItem if applicable

  @Column('varchar', { length: 255, nullable: true })
  @Index()
  tenantId?: string;

  @Column('varchar', { length: 255, nullable: true })
  userId?: string;

  @Column('varchar', { length: 1000 })
  s3Bucket!: string;

  @Column('varchar', { length: 2000 })
  s3Key!: string;

  @Column('varchar', { length: 50 })
  @Index()
  status!: ProcessingStatus;

  @Column('int', { default: 0 })
  totalChunks!: number; // Total number of page chunks

  @Column('int', { default: 0 })
  completedChunks!: number; // Number of completed chunks

  @Column('int', { default: 0 })
  failedChunks!: number; // Number of failed chunks

  @Column('int', { default: 0 })
  totalPages!: number; // Total pages in document

  @Column('int', { default: 50 })
  pagesPerChunk!: number; // Pages per chunk

  @Column('jsonb', { nullable: true })
  chunkProgress?: ChunkProgress[]; // Progress of each chunk

  @Column('text', { nullable: true })
  errorMessage?: string;

  @Column('bigint', { nullable: true })
  fileSizeBytes?: number;

  @Column('varchar', { length: 255, nullable: true })
  contentType?: string;

  @Column('boolean', { default: false })
  requiresOCR!: boolean;

  @Column('varchar', { length: 10, default: '1' })
  ocrJobs!: string; // Number of OCR threads

  @Column('timestamp', { nullable: true })
  startedAt?: Date;

  @Column('timestamp', { nullable: true })
  completedAt?: Date;

  @Column('int', { nullable: true })
  processingTimeSeconds?: number; // Total processing time

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  // Helper methods
  getProgressPercentage(): number {
    if (this.totalChunks === 0) return 0;
    return Math.round((this.completedChunks / this.totalChunks) * 100);
  }

  isComplete(): boolean {
    return this.status === ProcessingStatus.COMPLETED;
  }

  isFailed(): boolean {
    return this.status === ProcessingStatus.FAILED;
  }

  canRetry(): boolean {
    return this.status === ProcessingStatus.FAILED && this.failedChunks < this.totalChunks;
  }
}

