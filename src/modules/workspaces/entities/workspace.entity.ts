import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { BackupDestinationEntity } from '../../backups/entities/backup-destination.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import type { WorkspaceSize } from '../workspace-manifests';
import type { SeenChat } from '../workspace-chat.core';
import type {
  SeenTerminal,
  WorkspaceReason,
  WorkspaceStatus,
} from '../workspaces.core';

/** What was running inside at the last look. Names of programs, nothing they were given. */
export interface WorkspaceActivity {
  busy: string[];
  terminals: SeenTerminal[];
  /** Which conversations there are and how they are, never what they say. */
  chats?: SeenChat[];
  /** Which machine answered: another one means the programs of the first are gone. */
  machine?: string;
  at: string;
}

/**
 * A person's own environment beside the projects, not inside one. Which
 * projects it may reach is in `workspace_projects` and on its key.
 */
@Entity('workspaces')
@Unique('UQ_workspaces_uid', ['clusterId', 'uid'])
export class WorkspaceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Empty once its owner is gone: what is left of it is then deleted. */
  @Index('IDX_workspaces_owner')
  @Column({ type: 'uuid', nullable: true })
  ownerUserId: string | null;

  @ManyToOne(() => UserEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'ownerUserId',
    foreignKeyConstraintName: 'FK_workspaces_owner',
  })
  owner?: UserEntity | null;

  /** What the identity provider said of them at their last visit, for when they are away. */
  @Column({ type: 'jsonb', default: {} })
  ownerRoles: Record<string, Record<string, string>>;

  @Column({ type: 'uuid' })
  clusterId: string;

  @ManyToOne(() => ClusterEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'clusterId',
    foreignKeyConstraintName: 'FK_workspaces_cluster',
  })
  cluster?: ClusterEntity;

  @Column({ type: 'varchar', length: 60 })
  name: string;

  @Column({ type: 'varchar', length: 63, unique: true })
  namespace: string;

  @Column({ type: 'integer' })
  uid: number;

  @Column({ type: 'varchar', length: 16 })
  size: WorkspaceSize;

  @Column({ type: 'integer' })
  filesGb: number;

  /** Whether its server refuses to write past that size; null before anybody asked. */
  @Column({ type: 'boolean', nullable: true })
  sizeHeld: boolean | null;

  @Column({ type: 'varchar', length: 16, default: 'stopped' })
  status: WorkspaceStatus;

  @Column({ type: 'varchar', length: 40, nullable: true })
  reason: WorkspaceReason | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  statusSince: Date;

  /** One more at every start, so what was decided about an earlier one no longer counts. */
  @Column({ type: 'integer', default: 0 })
  generation: number;

  @Column({ type: 'integer', nullable: true })
  startSeconds: number | null;

  @Column({ type: 'integer' })
  idleMinutes: number;

  @Column({ type: 'boolean', default: false })
  keepOn: boolean;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  lastUsedAt: Date;

  @Column({ type: 'jsonb', nullable: true })
  activity: WorkspaceActivity | null;

  @Column({ type: 'uuid', nullable: true })
  keyId: string | null;

  /** Its appointments wait until the owner takes this away. */
  @Column({ type: 'timestamptz', nullable: true })
  jobsPausedAt: Date | null;

  /** Set by whoever runs the installation: stronger than anything the owner or a job asks. */
  @Column({ type: 'timestamptz', nullable: true })
  blockedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  backupDestinationId: string | null;

  @ManyToOne(() => BackupDestinationEntity, {
    onDelete: 'SET NULL',
    nullable: true,
  })
  @JoinColumn({
    name: 'backupDestinationId',
    foreignKeyConstraintName: 'FK_workspaces_backup_destination',
  })
  backupDestination?: BackupDestinationEntity | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastBackupAt: Date | null;

  @Column({ type: 'varchar', length: 280, nullable: true })
  lastBackupError: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
