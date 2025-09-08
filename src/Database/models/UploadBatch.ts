import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, OneToMany } from 'typeorm';
import { UploadItem } from './UploadItem';

export type BatchStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'partial';

@Entity('upload_batches')
export class UploadBatch {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'text', nullable: true })
  createdByUserId!: string | null;

  @Column({ type: 'varchar', length: 20, default: 'pending' })
  status!: BatchStatus;

  @Column({ type: 'integer', default: 0 })
  totalItems!: number;

  @Column({ type: 'integer', default: 0 })
  processedItems!: number;

  @Column({ type: 'integer', default: 0 })
  failedItems!: number;

  @Column({ type: 'text', nullable: true })
  errorMessage!: string | null;

  @OneToMany(() => UploadItem, (item) => item.batch, { cascade: ['insert'] })
  items!: UploadItem[];

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
