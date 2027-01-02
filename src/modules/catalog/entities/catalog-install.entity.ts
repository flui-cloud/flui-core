import {
  Check,
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  BeforeInsert,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogAppDefinitionEntity } from './catalog-app-definition.entity';
import { StackEntity } from '../../stacks/entities/stack.entity';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import type { RestoredInstall } from '../utils/restored-manifest.util';
import type { InstallResume } from '../utils/last-steps';
import { DependencyChoice } from '../interfaces/resolved-dependency.interface';

export interface ResourceOverrides {
  cpu?: { request?: string; limit?: string };
  memory?: { request?: string; limit?: string };
  replicas?: number;
}

@Entity('catalog_installs')
@Index('UQ_catalog_installs_stack_component', ['stackId', 'componentName'], {
  unique: true,
  where: '"stackId" IS NOT NULL AND "deletedAt" IS NULL',
})
@Index(
  'UQ_catalog_installs_instance_component',
  ['stackInstanceId', 'componentName'],
  {
    unique: true,
    where: '"stackInstanceId" IS NOT NULL AND "deletedAt" IS NULL',
  },
)
@Check(
  'CHK_catalog_installs_instance',
  '"stackInstanceId" IS NULL OR ("stackId" IS NULL AND "componentName" IS NOT NULL)',
)
export class CatalogInstallEntity {
  @PrimaryColumn('uuid')
  id: string;

  @BeforeInsert()
  generateId() {
    if (!this.id) {
      this.id = uuidv4();
    }
  }

  @Column('uuid')
  catalogAppDefinitionId: string;

  @ManyToOne(() => CatalogAppDefinitionEntity, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'catalogAppDefinitionId' })
  definition: CatalogAppDefinitionEntity;

  @Index()
  @Column('uuid')
  clusterId: string;

  @Column({ nullable: true })
  userId?: string;

  @Column({ nullable: true })
  userEmail?: string;

  /** The project the install was asked for; null means the installer's personal one. */
  @Column({ type: 'uuid', nullable: true })
  projectId?: string | null;

  /** The stack this install is a component of; its applications carry the same id. */
  @Column({ type: 'uuid', nullable: true })
  stackId?: string | null;

  @ManyToOne(() => StackEntity, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'stackId',
    foreignKeyConstraintName: 'FK_catalog_installs_stack',
  })
  stack?: StackEntity;

  /** The temporary instance it was made for. Null: it runs in its project's own space. */
  @Column({ type: 'uuid', nullable: true })
  stackInstanceId?: string | null;

  @ManyToOne(() => StackInstanceEntity, {
    onDelete: 'RESTRICT',
    nullable: true,
  })
  @JoinColumn({
    name: 'stackInstanceId',
    foreignKeyConstraintName: 'FK_catalog_installs_instance',
  })
  stackInstance?: StackInstanceEntity;

  @Column({ type: 'varchar', length: 100, nullable: true })
  componentName?: string | null;

  @Column({
    type: 'enum',
    enum: CatalogInstallStatus,
    default: CatalogInstallStatus.PENDING,
  })
  status: CatalogInstallStatus;

  @Column('uuid', { nullable: true })
  operationId?: string;

  @Column({ type: 'json', default: '[]' })
  applicationIds: string[];

  @Column({ type: 'json', default: '{}' })
  userInputs: Record<string, string>;

  @Column({ length: 20, nullable: true })
  authMode?: string;

  /**
   * With `authMode: oidc`, the customer identity install the app signs its
   * users in with. Absent: Flui sign-in, for the team.
   */
  @Column({ type: 'uuid', nullable: true })
  identityInstallId?: string | null;

  @Column({ type: 'json', default: '{}' })
  options: Record<string, boolean>;

  @Column({ type: 'json', default: '[]' })
  dependencyChoices: DependencyChoice[];

  @Column({ type: 'json', default: '[]' })
  dependencyInstallIds: string[];

  @Column({ type: 'json', default: '{}' })
  envOverrides: Record<string, string>;

  @Column({ type: 'json', nullable: true })
  resourceOverrides?: ResourceOverrides;

  /** Only on an install made to receive a backup. */
  @Column({ type: 'jsonb', nullable: true })
  restored?: RestoredInstall | null;

  /** Where an install that stopped short goes on from. Null on a finished one. */
  @Column({ type: 'jsonb', nullable: true })
  resume?: InstallResume | null;

  @Column({ length: 255 })
  displayName: string;

  @Column({ length: 255, unique: true })
  slug: string;

  @Column({ length: 255, nullable: true })
  requestedDomain?: string;

  @Column({ length: 16, nullable: true })
  requestedCertChallenge?: string;

  @Column({ length: 32, nullable: true })
  requestedCertificateProvider?: string;

  @Column({ length: 16, nullable: true })
  requestedHostnameMode?: string;

  @Column({ nullable: true })
  requestedTls?: boolean;

  @Column({ length: 255, nullable: true })
  resolvedFqdn?: string;

  @Column({ length: 255, nullable: true })
  oidcAppId?: string;

  @Column({ length: 255, nullable: true })
  oidcProjectId?: string;

  @Column({ default: false })
  skipEndpoint: boolean;

  @Column({ default: false })
  allowMasterPlacement: boolean;

  @Column({ length: 20, nullable: true })
  requestedExposure?: 'public' | 'internal';

  @Column({ type: 'text', nullable: true })
  errorMessage?: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  deletedAt?: Date;
}
