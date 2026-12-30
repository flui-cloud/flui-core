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
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import type {
  ForkPreviewSettings,
  StackPreviewSettings,
} from '../previews/stack-previews.core';
import type { InstanceDefaults } from '../core/instance-settings.core';
import type { CopiedData, StackCloning } from '../core/stack-cloning.core';

export enum StackOrigin {
  GROUPED = 'grouped',
  MANIFEST = 'manifest',
  CATALOG = 'catalog',
  CLONE = 'clone',
}

/** What a copy of the stack does with a dependency it does not own. */
export enum SharedDependencyOnCopy {
  /** The copy uses the same one. */
  SHARE = 'share',
  /** The copy leaves it out until whoever makes it says what to use. */
  ASK = 'ask',
}

export interface StackSharedDependency {
  name: string;
  applicationId?: string;
  /** Host or URL, for something that is not an application of this installation. */
  address?: string;
  onCopy: SharedDependencyOnCopy;
}

/**
 * Applications that are created, copied and removed together. Membership is on
 * the applications and installs themselves (`stackId`), so one application can
 * only ever be in one stack.
 */
@Entity('stacks')
@Index('UQ_stacks_project_slug', ['projectId', 'slug'], {
  unique: true,
  where: '"deletedAt" IS NULL',
})
export class StackEntity {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_stacks' })
  id: string;

  @Column('uuid')
  projectId: string;

  @ManyToOne(() => ProjectEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'projectId',
    foreignKeyConstraintName: 'FK_stacks_project',
  })
  project?: ProjectEntity;

  @Column('uuid')
  clusterId: string;

  @ManyToOne(() => ClusterEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'clusterId',
    foreignKeyConstraintName: 'FK_stacks_cluster',
  })
  cluster?: ClusterEntity;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  /** Taken from the name at creation; a later rename leaves it alone. */
  @Column({ type: 'varchar', length: 63 })
  slug: string;

  @Column({ type: 'varchar', length: 16 })
  origin: StackOrigin;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  sharedDependencies: StackSharedDependency[];

  /** What an instance of this stack starts from when the request does not say. */
  @Column({ type: 'jsonb', nullable: true })
  instanceDefaults: InstanceDefaults | null;

  /** Null until somebody sets previews of pull requests up: nothing happens by itself. */
  @Column({ type: 'jsonb', nullable: true })
  previews: StackPreviewSettings | null;

  /**
   * Set by an administrator of the installation, and never by who sets the
   * previews. Null: nothing from another repository is built or run.
   */
  @Column({ type: 'jsonb', nullable: true })
  forkPreviews: ForkPreviewSettings | null;

  /** By repository, why GitHub said nothing of its pull requests at the last look. */
  @Column({ type: 'jsonb', nullable: true })
  previewsTrouble: Record<string, string> | null;

  /** Set only while a permanent copy is being made into this stack. */
  @Column({ type: 'jsonb', nullable: true })
  cloning: StackCloning | null;

  /** Of a permanent copy made with the data of its original: what was copied, for as long as the stack exists. */
  @Column({ type: 'jsonb', nullable: true })
  copiedData: CopiedData | null;

  /** Null for a service credential, which is not a user. */
  @Column({ type: 'uuid', nullable: true })
  createdBy: string | null;

  @ManyToOne(() => UserEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'createdBy',
    foreignKeyConstraintName: 'FK_stacks_created_by',
  })
  creator?: UserEntity;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  deletedAt: Date | null;
}
