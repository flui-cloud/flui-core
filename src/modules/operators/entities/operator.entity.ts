import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { UserEntity } from '../../auth/entities/user.entity';
import type { SuspendedBy, Watch } from '../operators.core';

/**
 * An agent that starts by itself when something it watches goes wrong. What it
 * may reach is on its key and nowhere else, so every rule about keys holds for
 * it too.
 */
@Entity('agent_operators')
export class OperatorEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index('IDX_agent_operators_owner')
  @Column({ type: 'uuid' })
  ownerUserId: string;

  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'ownerUserId',
    foreignKeyConstraintName: 'FK_agent_operators_owner',
  })
  owner?: UserEntity;

  @Column({ type: 'uuid', unique: true })
  keyId: string;

  @Column({ type: 'varchar', length: 60 })
  name: string;

  @Column({ type: 'jsonb', default: [] })
  watches: Watch[];

  /** The changes it may ask for, by the names in `operator-tools.ts`. */
  @Column({ type: 'jsonb', default: [] })
  actions: string[];

  @Column({ type: 'text', nullable: true })
  instructions: string | null;

  @Column({ type: 'uuid', nullable: true })
  connectionId: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  provider: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  model: string | null;

  @Column({ type: 'integer' })
  runsPerDay: number;

  @Column({ type: 'integer' })
  tokensPerDay: number;

  @Column({ type: 'integer' })
  triesPerProblem: number;

  @Column({ type: 'integer' })
  pauseMinutes: number;

  @Column({ type: 'timestamptz', nullable: true })
  suspendedAt: Date | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  suspendedReason: SuspendedBy | null;

  /** What happened before this is not looked at: it was made, or resumed, then. */
  @Column({ type: 'timestamptz', default: () => 'now()' })
  activeSince: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
