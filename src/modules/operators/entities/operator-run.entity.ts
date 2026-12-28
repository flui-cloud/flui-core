import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import type {
  LookedAt,
  RunConclusion,
  RunReason,
  RunStatus,
  RunTrigger,
} from '../operators.core';
import { OperatorEntity } from './operator.entity';

/** One look of one Operator at one problem, from what started it to what it concluded. */
@Entity('agent_operator_runs')
@Unique('UQ_agent_operator_runs_event', ['operatorId', 'eventKey'])
@Index('IDX_agent_operator_runs_app', ['applicationId', 'createdAt'])
@Index('IDX_agent_operator_runs_owner', ['ownerUserId', 'createdAt'])
@Index('UQ_agent_operator_runs_app_running', ['applicationId'], {
  unique: true,
  where: `"status" = 'running'`,
})
@Index('UQ_agent_operator_runs_operator_running', ['operatorId'], {
  unique: true,
  where: `"status" = 'running'`,
})
export class OperatorRunEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  operatorId: string;

  @ManyToOne(() => OperatorEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'operatorId',
    foreignKeyConstraintName: 'FK_agent_operator_runs_operator',
  })
  operator?: OperatorEntity;

  @Column({ type: 'uuid' })
  ownerUserId: string;

  @Column({ type: 'uuid' })
  applicationId: string;

  @ManyToOne(() => ApplicationEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'applicationId',
    foreignKeyConstraintName: 'FK_agent_operator_runs_application',
  })
  application?: ApplicationEntity;

  /** The one thing that happened: told twice, it is still one run. */
  @Column({ type: 'varchar', length: 200 })
  eventKey: string;

  /** The kind of thing that happened, the same when it comes back. */
  @Column({ type: 'varchar', length: 200 })
  problemKey: string;

  @Column({ type: 'jsonb' })
  trigger: RunTrigger;

  @Column({ type: 'varchar', length: 16, default: 'queued' })
  status: RunStatus;

  @Column({ type: 'varchar', length: 40, nullable: true })
  reason: RunReason | null;

  @Column({ type: 'jsonb', default: [] })
  looked: LookedAt[];

  @Column({ type: 'jsonb', nullable: true })
  conclusion: RunConclusion | null;

  @Column({ type: 'uuid', nullable: true })
  requestId: string | null;

  @Column({ type: 'integer', default: 0 })
  tokens: number;

  @Column({ type: 'integer', default: 0 })
  starts: number;

  @Column({ type: 'uuid', nullable: true })
  claimToken: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  leaseUntil: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  startedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt: Date | null;
}
