import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, Index } from 'typeorm';
import { ChatSession } from './ChatSession';

/**
 * ChatMemory Entity
 * 
 * Stores persistent memory for chat sessions including:
 * - Document summaries and key facts
 * - Conversation context
 * - Query-response history
 */
@Entity('chat_memories')
export class ChatMemory {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => ChatSession, { onDelete: 'CASCADE' })
  @Index()
  session!: ChatSession;

  @Column({ type: 'uuid' })
  sessionId!: string;

  // Stored documents with summaries
  @Column({ type: 'jsonb', nullable: true })
  documents?: Array<{
    docId: string;
    docName: string;
    summary: string;
    keyFacts: string[];
    retrievedAt: Date;
    queryContext: string; // Query that retrieved it
    metadata?: Record<string, any>;
  }>;

  // Conversation summary
  @Column({ type: 'text', nullable: true })
  conversationSummary?: string;

  // Query-response history for context
  @Column({ type: 'jsonb', nullable: true })
  queryHistory?: Array<{
    query: string;
    response: string;
    timestamp: Date;
    usedRAG: boolean;
    documentIds: string[];
  }>;

  // Last memory update timestamp
  @UpdateDateColumn()
  lastUpdated!: Date;

  @CreateDateColumn()
  createdAt!: Date;

  /**
   * Get document by ID from memory
   */
  getDocument(docId: string): NonNullable<ChatMemory['documents']>[number] | undefined {
    return this.documents?.find(doc => doc.docId === docId);
  }

  /**
   * Check if document exists in memory
   */
  hasDocument(docId: string): boolean {
    return this.documents?.some(doc => doc.docId === docId) ?? false;
  }

  /**
   * Get recent query history (last N queries)
   */
  getRecentQueries(limit: number = 10): typeof this.queryHistory {
    if (!this.queryHistory) return [];
    return this.queryHistory.slice(-limit);
  }
}

