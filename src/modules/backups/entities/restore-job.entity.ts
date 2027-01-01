import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import {
  RestorePlacement,
  RestoreJobStatus,
  RestoreTargetKind,
  RestoreStrategy,
  STORED_RESTORE_STRATEGIES,
} from '../enums/restore-job.enum';

export interface RestoreTargetSelector {
  namespaces?: string[];
  applicationId?: string;
  namespaceMapping?: Record<string, string>;
  labelSelector?: string;
  /** database PITR target: create a fresh catalog install to restore into. */
  newInstall?: {
    name: string;
    clusterId: string;
    projectId?: string;
    force?: boolean;
  };
}

@Entity('restore_jobs')
@Index('idx_restore_jobs_user', ['userId'])
@Index('idx_restore_jobs_artifact', ['artifactId'])
@Index('idx_restore_jobs_status', ['status'])
export class RestoreJobEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid' })
  artifactId: string;

  @Column({ type: 'uuid' })
  sourceDestinationId: string;

  @Column({ type: 'uuid' })
  targetClusterId: string;

  @Column({ type: 'enum', enum: RestoreTargetKind })
  targetKind: RestoreTargetKind;

  /**
   * Beside the original, or onto it. Nullable only for rows written before this
   * existed — every path fills it now.
   */
  @Column({
    type: 'enum',
    enum: RestorePlacement,
    nullable: true,
  })
  placement?: RestorePlacement;

  @Column({ type: 'jsonb', default: {} })
  targetSelector: RestoreTargetSelector;

  @Column({
    type: 'enum',
    enum: STORED_RESTORE_STRATEGIES,
    nullable: true,
  })
  strategy?: RestoreStrategy;

  /** For PG_PITR: recover to this instant; null = latest (end of WAL). */
  @Column({ type: 'timestamptz', nullable: true })
  recoveryTargetTime?: Date;

  @Column({
    type: 'enum',
    enum: RestoreJobStatus,
    default: RestoreJobStatus.PENDING,
  })
  status: RestoreJobStatus;

  /** Whoever took the restore up last: a worker that finds another here stops. */
  @Column({ type: 'uuid', nullable: true })
  turn?: string;

  @Column({ type: 'jsonb', nullable: true })
  previewResult?: Record<string, any>;

  @Column({ type: 'uuid', nullable: true })
  infrastructureOperationId?: string;

  @Column({ type: 'text', nullable: true })
  errorMessage?: string;

  @Column({ type: 'timestamptz', nullable: true })
  startedAt?: Date;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt?: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
