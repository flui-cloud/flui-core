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
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { PreviewBuildStatus } from '../core/preview-build.core';

/**
 * An image made for temporary instances. Kept apart from the builds of the
 * application, where everything found is a candidate for release.
 */
@Entity('preview_builds')
@Index('UQ_preview_builds_commit', ['applicationId', 'commitSha'], {
  unique: true,
  where: `NOT "fork" AND "status" IN ('requested', 'building', 'ready')`,
})
@Index(
  'UQ_preview_builds_fork_commit',
  ['applicationId', 'commitSha', 'pullRequest'],
  {
    unique: true,
    where: `"fork" AND "status" IN ('requested', 'building', 'ready')`,
  },
)
export class PreviewBuildEntity {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_preview_builds',
  })
  id: string;

  @Column('uuid')
  applicationId: string;

  @ManyToOne(() => ApplicationEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'applicationId',
    foreignKeyConstraintName: 'FK_preview_builds_application',
  })
  application?: ApplicationEntity;

  @Column({ type: 'varchar', length: 40 })
  commitSha: string;

  /** A branch the commit was found on. Null when a pull request started it by itself. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  branch: string | null;

  /** The one it was first built for. The same commit is not built again for another. */
  @Column({ type: 'int', nullable: true })
  pullRequest: number | null;

  /** Its code is from another repository. It answers for no commit of this one, even for the same. */
  @Column({ type: 'boolean', default: false })
  fork: boolean;

  @Column({ type: 'varchar', length: 16 })
  status: PreviewBuildStatus;

  /** With its tag, which is the commit, and for a fork the pull request too. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  imageRef: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  imageDigest: string | null;

  /** What the build said, used only when the registry does not let Flui read it. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  reportedDigest: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  runId: string | null;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  runUrl: string | null;

  /** What started it on GitHub. Null until GitHub said so. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  event: string | null;

  /** How many times GitHub was asked to start it. */
  @Column({ type: 'smallint', default: 0 })
  attempts: number;

  @Column({ type: 'timestamptz', nullable: true })
  askedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  errorMessage: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt: Date | null;

  /** When its image was last handed to somebody: what keeps it from being cleaned up. */
  @Column({ type: 'timestamptz', nullable: true })
  usedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
