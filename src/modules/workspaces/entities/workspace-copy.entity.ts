import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { UserEntity } from '../../auth/entities/user.entity';
import { BackupDestinationEntity } from '../../backups/entities/backup-destination.entity';
import type { CopyStatus, CopyTrigger } from '../workspaces.core';
import { WorkspaceEntity } from './workspace.entity';

/** One backup of the files of a Workspace. It stays when the Workspace goes. */
@Entity('workspace_copies')
@Index('IDX_workspace_copies_owner', ['ownerUserId', 'createdAt'])
@Index('UQ_workspace_copies_running', ['sourceId'], {
  unique: true,
  where: `"status" = 'running'`,
})
export class WorkspaceCopyEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  ownerUserId: string;

  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'ownerUserId',
    foreignKeyConstraintName: 'FK_workspace_copies_owner',
  })
  owner?: UserEntity;

  @Column({ type: 'uuid', nullable: true })
  workspaceId: string | null;

  @ManyToOne(() => WorkspaceEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'workspaceId',
    foreignKeyConstraintName: 'FK_workspace_copies_workspace',
  })
  workspace?: WorkspaceEntity | null;

  /** The Workspace it was made of, there or not: it names the repository. */
  @Column({ type: 'uuid' })
  sourceId: string;

  @Column({ type: 'varchar', length: 60 })
  sourceName: string;

  @Column({ type: 'uuid' })
  destinationId: string;

  @ManyToOne(() => BackupDestinationEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'destinationId',
    foreignKeyConstraintName: 'FK_workspace_copies_destination',
  })
  destination?: BackupDestinationEntity;

  @Column({ type: 'varchar', length: 16, default: 'running' })
  status: CopyStatus;

  @Column({ type: 'varchar', length: 16 })
  trigger: CopyTrigger;

  @Column({ type: 'varchar', length: 64, nullable: true })
  snapshotId: string | null;

  @Column({ type: 'bigint', nullable: true })
  sizeBytes: string | null;

  /** Written while it is being made or brought back: a silent one was cut off. */
  @Column({ type: 'timestamptz', default: () => 'now()' })
  seenAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt: Date | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  returnStatus: CopyStatus | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  returnFolder: string | null;

  @Column({ type: 'uuid', nullable: true })
  returnWorkspaceId: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
