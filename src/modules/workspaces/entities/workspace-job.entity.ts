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
import { WorkspaceEntity } from './workspace.entity';

/**
 * A command Flui runs inside a Workspace at a set time. The appointment lives
 * here and not in the Workspace, which may well be off when it comes.
 */
@Entity('workspace_jobs')
@Index('IDX_workspace_jobs_next', ['nextAt'])
export class WorkspaceJobEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index('IDX_workspace_jobs_workspace')
  @Column({ type: 'uuid' })
  workspaceId: string;

  @ManyToOne(() => WorkspaceEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'workspaceId',
    foreignKeyConstraintName: 'FK_workspace_jobs_workspace',
  })
  workspace?: WorkspaceEntity;

  @Column({ type: 'varchar', length: 60 })
  name: string;

  @Column({ type: 'text' })
  command: string;

  @Column({ type: 'varchar', length: 300, default: '/work' })
  folder: string;

  @Column({ type: 'varchar', length: 100 })
  cron: string;

  @Column({ type: 'varchar', length: 64 })
  timezone: string;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  /** An appointment made under an earlier one is not kept. */
  @Column({ type: 'integer', default: 1 })
  revision: number;

  @Column({ type: 'integer' })
  lateMinutes: number;

  @Column({ type: 'integer' })
  timeoutMinutes: number;

  @Column({ type: 'timestamptz', nullable: true })
  nextAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
