import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * One chat with the Assistant, kept by Flui for the person who had it. What
 * was said can quote logs and settings, so it is only stored sealed.
 */
@Entity('assistant_conversations')
@Index('IDX_assistant_conversations_owner', ['ownerUserId', 'lastUsedAt'])
export class AssistantConversationEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  ownerUserId: string;

  /** The project the chat is about; none when it is about the installation. */
  @Column({ type: 'uuid', nullable: true })
  projectId: string | null;

  @Column({ type: 'text' })
  titleSealed: string;

  @Column({ type: 'text', nullable: true })
  stateSealed: string | null;

  /** It stopped on something only the person can allow. */
  @Column({ type: 'boolean', default: false })
  waiting: boolean;

  /** Set while an answer is being written, so two devices do not answer over each other. */
  @Column({ type: 'timestamptz', nullable: true })
  busyUntil: Date | null;

  @Column({ type: 'timestamptz' })
  lastUsedAt: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
