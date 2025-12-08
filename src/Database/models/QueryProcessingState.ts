import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, Index } from 'typeorm';
import { User } from './User';
import { ChatSession } from './ChatSession';

export type ProcessingStatus = 'pending' | 'analyzing' | 'searching' | 'processing' | 'generating' | 'completed' | 'failed';

@Entity('query_processing_states')
export class QueryProcessingState {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  user!: User;

  @ManyToOne(() => ChatSession, { onDelete: 'CASCADE', nullable: true })
  session?: ChatSession;

  @Index()
  @Column({ type: 'varchar', length: 50, default: 'pending' })
  status!: ProcessingStatus;

  @Column({ type: 'text', nullable: true })
  currentStepMessage?: string;

  @Column({ type: 'integer', nullable: true })
  progressPercentage?: number;

  @Column({ type: 'text' })
  rawQuery!: string;

  @Column({ type: 'jsonb', nullable: true })
  conversationContext?: {
    recentMessages?: Array<{
      type: 'user' | 'assistant';
      content: string;
      createdAt?: Date;
    }>;
    attachedDocuments?: Array<{
      docId: string;
      docName: string;
      s3Key: string;
      uploadedAt: string;
    }>;
    activeDocuments?: Array<{
      docId: string;
      docName: string;
      s3Key: string;
      uploadedAt: string;
    }>;
  };

  @Column({ type: 'jsonb', nullable: true })
  querySpec?: {
    intent: string;
    query_text: string;
    parties?: string[];
    case_names?: string[];
    jurisdictions?: string[];
    topics?: string[];
    doc_refs?: string[];
    confidence: number;
    original_query: string;
  };

  @Column({ type: 'jsonb', nullable: true })
  searchOptions?: {
    tenantId?: string;
    docId?: string;
    maxResults?: number;
    minScore?: number;
    searchType?: 'vector' | 'text' | 'hybrid';
    displayLimit?: number;
    llmLimit?: number;
  };

  @Column({ type: 'jsonb', nullable: true })
  response?: {
    text: string;
    model: string;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
    sources?: Array<{
      chunk_id: string;
      doc_id: string;
      original_file_name?: string;
      s3_url?: string;
      s3_key?: string;
      text: string;
      score: number;
      page_number?: number;
      section_title?: string;
      clause_number?: string;
      source_context?: string;
    }>;
    documentMatches?: Array<{
      doc_id?: string;
      original_file_name?: string;
      s3_url?: string;
      s3_key?: string;
      bestScore: number;
      totalMatches: number;
      pageNumbers: number[];
      topSnippets: Array<{
        chunk_id: string;
        text: string;
        score?: number;
        page_number?: number;
        section_title?: string;
        clause_number?: string;
      }>;
    }>;
    llmContextChunkIds?: string[];
  };

  @Column({ type: 'text', nullable: true })
  errorMessage?: string;

  @Column({ type: 'jsonb', nullable: true })
  metadata?: {
    processingTime?: number; // milliseconds
    transformationTime?: number;
    searchTime?: number;
    generationTime?: number;
    totalTokens?: number;
  };

  @Column({ type: 'timestamp', nullable: true })
  startedAt?: Date;

  @Column({ type: 'timestamp', nullable: true })
  completedAt?: Date;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}


