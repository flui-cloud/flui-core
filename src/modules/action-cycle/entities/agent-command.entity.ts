import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { CommandStatus } from '../commands/command.core';

/**
 * An approved request Flui has taken over. Written in the same transaction as
 * the decision, so an approval without its command cannot exist.
 */
@Entity('agent_commands')
@Index(['status', 'leaseUntil'])
@Index(['ownerUserId', 'createdAt'])
export class AgentCommandEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid', unique: true })
  proposalId: string;

  @Column({ type: 'varchar' })
  ownerUserId: string;

  @Column({ type: 'varchar', nullable: true })
  keyId?: string | null;

  @Column({ type: 'varchar' })
  action: string;

  /** Stamped on whatever the command starts: the concession when there is one, the request otherwise. */
  @Column({ type: 'varchar' })
  grantId: string;

  /** The provider roles the person held when deciding; they can only narrow the requester's. */
  @Column({ type: 'jsonb', nullable: true })
  deciderRoles?: Record<string, Record<string, string>> | null;

  @Column({ type: 'varchar', default: 'AUTHORIZED' })
  status: CommandStatus;

  /** Why it was blocked, failed or is uncertain: a word for programs. */
  @Column({ type: 'varchar', nullable: true })
  reason?: string | null;

  /** The same, in words for a person. */
  @Column({ type: 'text', nullable: true })
  message?: string | null;

  @Column({ type: 'uuid', nullable: true })
  operationId?: string | null;

  @Column({ type: 'jsonb', nullable: true })
  observed?: Record<string, unknown> | null;

  /** What the route answered, sealed: a repeated call gets it back instead of a second effect. */
  @Column({ type: 'text', nullable: true })
  resultSealed?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  collectedAt?: Date | null;

  @Column({ type: 'timestamptz' })
  consentExpiresAt: Date;

  @Column({ type: 'uuid', nullable: true })
  claimToken?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  leaseUntil?: Date | null;

  /** Written just before the effect. Set with no answer after it means the outcome has to be checked. */
  @Column({ type: 'timestamptz', nullable: true })
  dispatchedAt?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt?: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
