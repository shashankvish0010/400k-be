import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, ManyToOne, Index } from 'typeorm';
import { User } from './User';
import { ChatSession } from './ChatSession';

export type MessageType = 'user' | 'assistant';

@Entity('chat_messages')
export class ChatMessage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => ChatSession, (session) => session.messages, { onDelete: 'CASCADE' })
  session!: ChatSession;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  user!: User;

  @Index()
  @Column({ type: 'varchar', length: 20 })
  type!: MessageType;

  @Column({ type: 'text' })
  content!: string;

  @Column({ type: 'jsonb', nullable: true })
  sources?: Array<{
    chunk_id: string;
    doc_id: string;
    original_file_name?: string;
    text: string;
    score: number;
    page_number?: number;
    section_title?: string;
    clause_number?: string;
    source_context?: string;
  }>;

  @Column({ type: 'jsonb', nullable: true })
  metadata?: {
    model?: string;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
    confidence?: number;
    searchOptions?: {
      tenantId?: string;
      docId?: string;
      maxResults?: number;
      minScore?: number;
      searchType?: 'vector' | 'text' | 'hybrid';
      displayLimit?: number;
      llmLimit?: number;
    };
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

  // Track which documents were active when this message was sent
  @Column({ type: 'jsonb', nullable: true })
  activeDocuments?: Array<{
    docId: string;
    docName: string;
    s3Key: string;
    uploadedAt: string;
  }>;

  @CreateDateColumn()
  createdAt!: Date;
}
