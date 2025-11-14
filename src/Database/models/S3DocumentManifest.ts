import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

export type ManifestStatus = 'pending' | 'processing' | 'indexed' | 'failed';

@Entity('s3_document_manifest')
export class S3DocumentManifest {
  @PrimaryGeneratedColumn('uuid')
  doc_id!: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 512 })
  s3_key!: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  s3_version_id!: string | null; // For versioned buckets

  @Column({ type: 'varchar', length: 64, nullable: true })
  s3_etag!: string | null; // For change detection

  @Column({ type: 'bigint', nullable: true })
  file_size_bytes!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  content_type!: string | null;

  @Column({ 
    type: 'varchar',
    length: 20,
    default: 'pending'
  })
  status!: ManifestStatus;

  @Column({ type: 'int', default: 0 })
  try_count!: number;

  @Column({ type: 'text', nullable: true })
  last_error!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  indexed_at!: Date | null;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;
}

