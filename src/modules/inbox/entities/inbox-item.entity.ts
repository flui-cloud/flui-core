import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import type {
  InboxKind,
  InboxRing,
  InboxState,
  InboxTone,
} from '../inbox.core';

/**
 * One thing one person has to know or answer. It says where to look; the
 * decision, the result and the audit stay with whoever owns them, so reading,
 * archiving or deleting an item never changes any of those.
 */
@Entity('inbox_items')
@Unique('UQ_inbox_items_topic', ['topicKey', 'recipientUserId'])
@Index('IDX_inbox_items_recipient', ['recipientUserId', 'changedAt'])
@Index('IDX_inbox_items_changed', ['changedAt'])
export class InboxItemEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  recipientUserId: string;

  /** What it is about: every event on the same thing updates the same item. */
  @Column({ type: 'varchar', length: 200 })
  topicKey: string;

  @Column({ type: 'varchar', length: 16 })
  kind: InboxKind;

  @Column({ type: 'varchar', length: 16 })
  state: InboxState;

  /** How far the thing has got. Within a round it only goes up. */
  @Column({ type: 'smallint' })
  stage: number;

  /** When this episode of it began; the same thing asked again starts another. */
  @Column({ type: 'timestamptz' })
  round: Date;

  /** After this an item that waits for an answer can no longer be answered. */
  @Column({ type: 'timestamptz', nullable: true })
  openUntil: Date | null;

  @Column({ type: 'varchar', length: 16 })
  tone: InboxTone;

  @Column({ type: 'varchar', length: 200 })
  title: string;

  @Column({ type: 'varchar', length: 400, nullable: true })
  body: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  link: string | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  linkLabel: string | null;

  @Column({ type: 'uuid', nullable: true })
  applicationId: string | null;

  @Column({ type: 'uuid', nullable: true })
  projectId: string | null;

  @Column({ type: 'uuid', nullable: true })
  clusterId: string | null;

  /** Installation-wide permissions, any of which lets it be read; empty means administrators only. */
  @Column({ type: 'jsonb', nullable: true })
  needs: string[] | null;

  /** The kind of alert it is, as a person turns kinds on and off; empty on all the rest. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  about: string | null;

  /** How much it matters on a phone. Empty on what was written before 0.17.0-rc.10. */
  @Column({ type: 'varchar', length: 8, nullable: true })
  rings: InboxRing | null;

  /** One fault often fails in several places: these share a key, and ring once. */
  @Column({ type: 'varchar', length: 200, nullable: true })
  foldKey: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  rangAt: Date | null;

  /** How grave it was when it rang: only what is no graver is folded into it. */
  @Column({ type: 'smallint', nullable: true })
  rangAs: number | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  changedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  readAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  archivedAt: Date | null;

  /** Kept until it is old, so that the sweep does not bring it back. */
  @Column({ type: 'timestamptz', nullable: true })
  removedAt: Date | null;
}
