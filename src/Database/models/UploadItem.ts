import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, Index } from 'typeorm';
import { UploadBatch } from './UploadBatch';

export type UploadStatus = 'queued' | 'uploading' | 'uploaded' | 'failed';

@Entity('upload_items')
export class UploadItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => UploadBatch, (batch) => batch.items, { onDelete: 'CASCADE' })
  batch!: UploadBatch;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  originalFileName!: string;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  objectKey!: string;

  // File browser fields
  @Index()
  @Column({ type: 'varchar', length: 500, nullable: true })
  folderPath!: string | null; // e.g., "contracts/2024/january/"

  @Index()
  @Column({ type: 'varchar', length: 255, nullable: true })
  fileName!: string | null; // just the file name without path

  @Column({ type: 'boolean', default: false })
  isFolder!: boolean; // for future folder-only records

  @Index()
  @Column({ type: 'varchar', length: 500, nullable: true })
  parentPath!: string | null; // immediate parent for quick queries

  @Column({ type: 'varchar', length: 100 })
  contentType!: string;

  @Column({ type: 'bigint' })
  contentLength!: string; // store as string to support bigints on JS side

  @Column({ type: 'varchar', length: 20, default: 'queued' })
  status!: UploadStatus;

  @Column({ type: 'text', nullable: true })
  errorMessage!: string | null;

  @Column({ type: 'text', nullable: true })
  presignedUrl!: string | null;

  // Document summary fields
  @Column({ type: 'text', nullable: true })
  summary!: string | null;

  @Column({ type: 'varchar', length: 20, default: 'pending' })
  summaryStatus!: 'pending' | 'processing' | 'completed' | 'failed';

  @Column({ type: 'text', nullable: true })
  summaryError!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  summaryUpdatedAt!: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
