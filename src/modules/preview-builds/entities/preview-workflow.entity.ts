import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  OneToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';

/** The workflow that builds previews of an application, as it was put in its repository. */
@Entity('preview_workflows')
export class PreviewWorkflowEntity {
  @PrimaryColumn('uuid', { primaryKeyConstraintName: 'PK_preview_workflows' })
  applicationId: string;

  @OneToOne(() => ApplicationEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'applicationId',
    foreignKeyConstraintName: 'FK_preview_workflows_application',
  })
  application?: ApplicationEntity;

  /** As it was then: it names the file and the secrets that are in the repository. */
  @Column({ type: 'varchar', length: 255 })
  slug: string;

  /** What GitHub calls the repository whatever its name becomes, and whoever takes the old one. */
  @Column({ type: 'varchar', length: 32 })
  githubRepositoryId: string;

  @Column({ type: 'varchar', length: 255 })
  repositoryFullName: string;

  /** The stack its key is good for. In another one the application needs a new key. */
  @Column('uuid')
  stackId: string;

  /** What its builds sign their reports with, encrypted. */
  @Column({ type: 'text', select: false })
  keySealed?: string;

  /** The default branch of the repository: GitHub starts a workflow on request only from there. */
  @Column({ type: 'varchar', length: 255 })
  branch: string;

  @Column({ type: 'varchar', length: 400 })
  imageName: string;

  /** Null on GitHub Container Registry. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  registryHost: string | null;

  /** Whether opening a pull request, or pushing to one, starts a build by itself. */
  @Column({ type: 'boolean', default: false })
  automatic: boolean;

  /** Whether the workflow that builds pull requests of other repositories is there too. */
  @Column({ type: 'boolean', default: false })
  forks: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
