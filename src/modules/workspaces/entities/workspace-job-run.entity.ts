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
import type { JobReason, JobStatus } from '../workspaces.core';
import { WorkspaceJobEntity } from './workspace-job.entity';

/** One appointment: this job, at this moment, once. */
@Entity('workspace_job_runs')
@Unique('UQ_workspace_job_runs_due', ['jobId', 'dueAt'])
@Index('IDX_workspace_job_runs_open', ['workspaceId', 'status'])
export class WorkspaceJobRunEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  jobId: string;

  @ManyToOne(() => WorkspaceJobEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'jobId',
    foreignKeyConstraintName: 'FK_workspace_job_runs_job',
  })
  job?: WorkspaceJobEntity;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'integer' })
  revision: number;

  @Column({ type: 'timestamptz' })
  dueAt: Date;

  @Column({ type: 'varchar', length: 16, default: 'waiting' })
  status: JobStatus;

  @Column({ type: 'varchar', length: 40, nullable: true })
  reason: JobReason | null;

  /** Earlier appointments that went by with this one while Flui was off. */
  @Column({ type: 'integer', default: 0 })
  skipped: number;

  @Column({ type: 'integer', default: 0 })
  tries: number;

  @Column({ type: 'integer', nullable: true })
  exitCode: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  startedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
