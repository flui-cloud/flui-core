import {
  Check,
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
import type { InstanceCeiling } from '../core/instance-limits.core';
import type { InstanceSettings } from '../core/instance-settings.core';
import type { DataWanted, InstanceData } from '../data/instance-data.core';
import type { InstanceSleep } from '../sleep/instance-sleep.core';
import type { RealDataRequest } from '../data/real/real-data.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackEntity } from './stack.entity';

/** Where the request came from. Who made it is `requestedBy`. */
export interface StackInstanceOrigin {
  via: 'dashboard' | 'cli' | 'mcp' | 'api' | 'pull_request';
  pullRequest?: {
    repository: string;
    number: number;
    /** Its code is from another repository. */
    fork?: true;
  };
  /**
   * Its space was closed for something that ran or came there, and is never
   * opened again, also once that is gone. Set by Flui only.
   */
  keptClosed?: true;
  /**
   * Whether it was ever given a key of the original. Not there on one made
   * before Flui wrote it down. Set by Flui only.
   */
  carriesKeys?: boolean;
}

/** What was asked to run for one component. One not listed runs what the stack runs. */
export interface StackInstanceVersion {
  component: string;
  from: 'branch' | 'tag' | 'commit' | 'pull_request' | 'artifact';
  ref: string;
  /** The commit of a pull request it was built from. Set by Flui only. */
  commit?: string;
  /** What it stood for when it was asked: a branch that moves meanwhile changes nothing. Set by Flui only. */
  image?: { ref: string; digest: string };
}

/** What stands in, in this instance, for a dependency its stack asks about. */
export interface StackInstanceDependencyChoice {
  /** The shared dependency of the stack it answers for. */
  name: string;
  applicationId?: string;
  /** Host or URL, for something that is not an application of this installation. */
  address?: string;
}

/** Something of the instance that is still there after its removal was tried. */
export interface StackInstanceRemain {
  /** In words: an application, a volume, a DNS record. */
  kind: string;
  name: string;
  /** Where a person finds it: a cluster, a DNS zone, a repository. */
  where?: string;
  reason?: string;
  /** Flui could not tell that it is the instance's, so it never removes it. */
  notOurs?: true;
  /**
   * It is where Flui removes nothing by itself: a repository, a backup storage,
   * a copy of a DNS zone. It holds no removal back, and is what an instance
   * already removed still lists.
   */
  outside?: true;
  /** When it was first found left. */
  since?: string;
}

/**
 * A temporary copy of a stack, in a space of its own and with a deadline. The
 * row is written before anything it describes exists, so whatever is made
 * afterwards can always be found and removed.
 */
@Entity('stack_instances')
@Index('UQ_stack_instances_origin', ['stackId', 'originKey'], {
  unique: true,
  where: '"cleaningSince" IS NULL',
})
@Index('IDX_stack_instances_state_expires', ['state', 'expiresAt'])
@Index('IDX_stack_instances_project', ['projectId'])
@Check(
  'CHK_stack_instances_project',
  `"projectId" IS NOT NULL OR "state" = 'removed'`,
)
export class StackInstanceEntity {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_stack_instances',
  })
  id: string;

  /** Ends every name inside the instance, so none is ever the source's. */
  @Index('UQ_stack_instances_code', { unique: true })
  @Column({ type: 'varchar', length: 8 })
  code: string;

  /** Null once the stack is deleted for good with its project. */
  @Column({ type: 'uuid', nullable: true })
  stackId: string | null;

  @ManyToOne(() => StackEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'stackId',
    foreignKeyConstraintName: 'FK_stack_instances_stack',
  })
  stack?: StackEntity;

  /** Null only in the history of a deleted project: until it is removed, an instance keeps its project from going. */
  @Column({ type: 'uuid', nullable: true })
  projectId: string | null;

  @ManyToOne(() => ProjectEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'projectId',
    foreignKeyConstraintName: 'FK_stack_instances_project',
  })
  project?: ProjectEntity;

  /** Not always the one the stack runs on. */
  @Column('uuid')
  clusterId: string;

  @ManyToOne(() => ClusterEntity, { onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'clusterId',
    foreignKeyConstraintName: 'FK_stack_instances_cluster',
  })
  cluster?: ClusterEntity;

  @Index('UQ_stack_instances_namespace', { unique: true })
  @Column({ type: 'varchar', length: 63 })
  namespace: string;

  @Column({ type: 'varchar', length: 16 })
  state: StackInstanceState;

  /** Goes up whenever what is wanted changes: work begun for an earlier one no longer counts. */
  @Column({ type: 'int', default: 1 })
  generation: number;

  /** The same key twice is the same instance, for as long as it is wanted. */
  @Column({ type: 'varchar', length: 255 })
  originKey: string;

  @Column({ type: 'jsonb' })
  origin: StackInstanceOrigin;

  /** Null for a service credential, which is not a user. */
  @Column({ type: 'uuid', nullable: true })
  requestedBy: string | null;

  @ManyToOne(() => UserEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'requestedBy',
    foreignKeyConstraintName: 'FK_stack_instances_requested_by',
  })
  requester?: UserEntity;

  @Column({ type: 'jsonb', default: [] })
  versions: StackInstanceVersion[];

  @Column({ type: 'jsonb', default: [] })
  dependencyChoices: StackInstanceDependencyChoice[];

  /**
   * What the stack was when it was copied, encrypted as one piece. It has no
   * secret of the source, only where each one is. Read only when asked for by name.
   */
  @Column({ type: 'text', nullable: true, select: false })
  snapshotSealed?: string | null;

  /** What the person said of the values that stay with the source, encrypted: it may hold secrets. */
  @Column({ type: 'text', nullable: true, select: false })
  answersSealed?: string | null;

  /**
   * Its address for each public one of its stack. Written before anything
   * answers there, so whatever is published can be found and removed.
   */
  @Column({ type: 'jsonb', nullable: true })
  addresses?: Record<string, string> | null;

  /** When a person last said the data is good after a release that may have left it half changed. */
  @Column({ type: 'timestamptz', nullable: true })
  dataCheckedAt?: Date | null;

  /**
   * What Flui did to its data: the steps that ran and how each ended, what is
   * saved. Written only by the worker that holds it, and read only when asked for by name.
   */
  @Column({ type: 'jsonb', nullable: true, select: false })
  data?: InstanceData | null;

  /** What people asked about its data, each with the generation it was asked at. */
  @Column({ type: 'jsonb', nullable: true })
  dataWanted?: DataWanted | null;

  /** Null unless it sleeps or is being woken. */
  @Column({ type: 'jsonb', nullable: true })
  asleep?: InstanceSleep | null;

  /** When somebody who may open it last did, to the minute. */
  @Column({ type: 'timestamptz', nullable: true, default: () => 'now()' })
  activeAt?: Date | null;

  /**
   * Set the first time somebody asks for the data of the original in it, and
   * never taken back: from then on it reaches nothing outside itself.
   */
  @Column({ type: 'jsonb', nullable: true })
  realData?: RealDataRequest | null;

  /**
   * What it is guaranteed on its cluster, held until its applications are
   * running. `onNewServer` when there was no room for it as things were, and
   * it was accepted because a server would be added: it may have to wait.
   */
  @Column({ type: 'jsonb', nullable: true })
  reserved: {
    cpuMillicores: number;
    memoryMi: number;
    onNewServer?: true;
  } | null;

  /** The most it may use, as the limits were when it was asked for. */
  @Column({ type: 'jsonb', nullable: true })
  ceiling: InstanceCeiling | null;

  /** What was chosen for it, as it was then. Written once, with the row. */
  @Column({ type: 'jsonb', nullable: true, update: false })
  settings?: InstanceSettings | null;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  /** Held while one worker works on the instance; it runs out if that worker dies. */
  @Column({ type: 'uuid', nullable: true })
  lockToken: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lockExpiresAt: Date | null;

  /** When its removal was asked for; null for as long as somebody wants it. */
  @Column({ type: 'timestamptz', nullable: true })
  cleaningSince: Date | null;

  /** On one that is removed, only what is `outside`. */
  @Column({ type: 'jsonb', default: [] })
  remains: StackInstanceRemain[];

  @Column({ type: 'timestamptz', nullable: true })
  removedAt: Date | null;

  /** On one that is removed, what could no longer be checked. */
  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
