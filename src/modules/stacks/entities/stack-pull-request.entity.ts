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
import { StackEntity } from './stack.entity';

/** Why an instance is to be made: it was opened or pushed to, it was reopened, or a person asked. */
export type PreviewWantedAs = 'opened' | 'reopened' | 'asked';

export interface PreviewCommentState {
  /** Null while GitHub has none by Flui. */
  id: number | null;
  /** A digest of what it says, so the same is not written twice. */
  said: string | null;
  /** It tells of an instance: looked at, also once the pull request is closed, until it no longer does. */
  there?: true;
  /** Something is still to be written there. */
  due?: true;
  /** Since when GitHub has not taken it. */
  since?: string;
  /** Somebody deleted it: it is not written again. */
  gone?: true;
  /** What GitHub does not let Flui do there. */
  refused: Array<'comment' | 'status'>;
}

/**
 * How far Flui is with one pull request of a stack: what it saw last, and what
 * it is doing about it. The instance itself is found by its key and never from
 * here, so losing a row loses no instance.
 */
@Entity('stack_pull_requests')
@Index('UQ_stack_pull_requests', ['stackId', 'githubRepositoryId', 'number'], {
  unique: true,
})
export class StackPullRequestEntity {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_stack_pull_requests',
  })
  id: string;

  @Column('uuid')
  stackId: string;

  @ManyToOne(() => StackEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'stackId',
    foreignKeyConstraintName: 'FK_stack_pull_requests_stack',
  })
  stack?: StackEntity;

  /** What GitHub calls the repository whatever its name becomes. */
  @Column({ type: 'varchar', length: 32 })
  githubRepositoryId: string;

  @Column({ type: 'varchar', length: 255 })
  repositoryFullName: string;

  @Column('int')
  number: number;

  /** Its commits come from another repository. */
  @Column({ type: 'boolean', default: false })
  fork: boolean;

  @Column('boolean')
  open: boolean;

  /**
   * When it was closed: what GitHub says, or when Flui noticed if it does not.
   * Null while it is open, and for one closed before Flui kept this.
   */
  @Column({ type: 'timestamptz', nullable: true })
  closedAt: Date | null;

  /** Its last commit, when Flui looked. */
  @Column({ type: 'varchar', length: 40 })
  headSha: string;

  /** The commit nothing more is done for, however that ended. Another one starts over. */
  @Column({ type: 'varchar', length: 40, nullable: true })
  settledSha: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  wantedAs: PreviewWantedAs | null;

  /** Who asked, for one that is `asked`: it is made in their name. */
  @Column({ type: 'uuid', nullable: true })
  askedBy: string | null;

  @ManyToOne(() => UserEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'askedBy',
    foreignKeyConstraintName: 'FK_stack_pull_requests_asked_by',
  })
  asker?: UserEntity;

  /** Tells one request from the next: what was being done for an older one no longer counts. */
  @Column({ type: 'timestamptz', nullable: true })
  askedAt: Date | null;

  /**
   * The generation of its instance whose data that person said is good. It is
   * worth nothing for a later one: what ran since may have changed the data.
   */
  @Column({ type: 'integer', nullable: true })
  vouchedGeneration: number | null;

  /** What is being built for `commit`, by application, and since when that waits for GitHub. */
  @Column({ type: 'jsonb', nullable: true })
  work: {
    commit: string;
    builds: Record<string, string | null>;
    waitsSince?: string;
  } | null;

  /** The last instance made for it, which may be gone. */
  @Column({ type: 'uuid', nullable: true })
  instanceId: string | null;

  /** In words, what stands in the way. */
  @Column({ type: 'text', nullable: true })
  note: string | null;

  /** The same for anybody who reads the pull request: nothing of the installation in it. */
  @Column({ type: 'text', nullable: true })
  publicNote: string | null;

  /** What Flui wrote on GitHub. Null until it does. */
  @Column({ type: 'jsonb', nullable: true })
  comment: PreviewCommentState | null;

  /** Not looked at again before then, unless something changes. */
  @Column({ type: 'timestamptz', nullable: true })
  retryAt: Date | null;

  /** Held while one worker follows it; it runs out if that worker dies. */
  @Column({ type: 'uuid', nullable: true })
  lockToken: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lockExpiresAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
