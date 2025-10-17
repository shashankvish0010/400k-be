import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, OneToMany, Index } from 'typeorm';
import { User } from './User';
import { ChatMessage } from './ChatMessage';

@Entity('chat_sessions')
export class ChatSession {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  user!: User;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  title!: string;

  @Column({ type: 'text', nullable: true })
  description?: string;

  @Column({ type: 'varchar', length: 50, default: 'active' })
  status!: 'active' | 'archived' | 'deleted';

  @Column({ type: 'integer', default: 0 })
  messageCount!: number;

  @Column({ type: 'timestamp', nullable: true })
  lastMessageAt?: Date;

  // Attached documents for chat-specific document Q&A
  @Column({ type: 'jsonb', nullable: true })
  attachedDocuments?: Array<{
    docId: string;
    docName: string;
    s3Key: string;
    uploadedAt: string;
  }>;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @OneToMany(() => ChatMessage, (message) => message.session, { cascade: true })
  messages!: ChatMessage[];
}
