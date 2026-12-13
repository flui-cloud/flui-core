import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository as TypeOrmRepository, In, IsNull, Not } from 'typeorm';
import { ApplicationEntity } from '../entities/application.entity';
import { isPlatformOwned } from '../constants/app-provenance';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ApplicationKind } from '../enums/application-kind.enum';

/** Stable code for the refusal below, so a client can recognise it. */
export const PROJECTION_NOT_REMOVABLE_CODE = 'APP_IS_A_PLATFORM_PROJECTION';

const OBSERVABLE_STATUSES = [
  ApplicationStatus.RUNNING,
  ApplicationStatus.DEGRADED,
  ApplicationStatus.FAILED,
  ApplicationStatus.WAITING_FOR_ROOM,
] as const;

/** How long an app may read `updating` before an absent deploy is believed. */
export const ORPHANED_UPDATE_AFTER_MINUTES = 1;

@Injectable()
export class ApplicationsRepository {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly repository: TypeOrmRepository<ApplicationEntity>,
  ) {}

  async create(data: Partial<ApplicationEntity>): Promise<ApplicationEntity> {
    const entity = this.repository.create(data);
    return this.repository.save(entity);
  }

  async findById(id: string): Promise<ApplicationEntity | null> {
    return this.repository.findOne({
      where: { id, deletedAt: IsNull() },
      relations: ['revisions', 'appResources'],
    });
  }

  async findByIdLite(id: string): Promise<ApplicationEntity | null> {
    return this.repository.findOne({ where: { id, deletedAt: IsNull() } });
  }

  async findByIdsLite(ids: string[]): Promise<ApplicationEntity[]> {
    if (ids.length === 0) return [];
    return this.repository.findBy({ id: In(ids), deletedAt: IsNull() });
  }

  async findBySlug(slug: string): Promise<ApplicationEntity | null> {
    return this.repository.findOne({
      where: { slug },
      relations: ['revisions', 'appResources'],
    });
  }

  async findByClusterId(
    clusterId: string,
    filters?: {
      category?: ApplicationCategory;
      kind?: ApplicationKind;
      status?: ApplicationStatus;
    },
  ): Promise<ApplicationEntity[]> {
    const where: Record<string, any> = { clusterId, deletedAt: IsNull() };
    if (filters?.category) {
      where.category = filters.category;
    }
    if (filters?.kind) {
      where.kind = filters.kind;
    }
    if (filters?.status) {
      where.status = filters.status;
    }
    return this.repository.find({
      where,
      order: { createdAt: 'DESC' },
    });
  }

  async findByClusterIdAndCategory(
    clusterId: string,
    category: ApplicationCategory,
  ): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: { clusterId, category, deletedAt: IsNull() },
      order: { createdAt: 'DESC' },
    });
  }

  async update(
    id: string,
    data: Partial<ApplicationEntity>,
  ): Promise<ApplicationEntity> {
    await this.repository.update(id, data);
    return this.findById(id);
  }

  async updateStatus(id: string, status: ApplicationStatus): Promise<void> {
    await this.repository.update(id, { status });
  }

  async softDelete(id: string): Promise<void> {
    await this.assertNotAProjection(id);
    await this.repository.update(id, {
      deletedAt: new Date(),
      status: ApplicationStatus.DELETED,
    });
  }

  async delete(id: string): Promise<void> {
    await this.assertNotAProjection(id);
    await this.repository.delete(id);
  }

  /**
   * Flui does not own the lifecycle of what it discovered.
   *
   * A row whose provenance says `platform` is a *projection*: the bootstrap put
   * the thing on the cluster, discovery mirrored it here so that logs, metrics,
   * topology and "show the system apps" have something to read. Removing the
   * projection removes the reading, not the thing — the workload keeps running
   * and the next discovery pass writes the row back. So the verb is refused,
   * and refused with the reason that is actually true, instead of with
   * `systemProtected`, a flag Flui sets on itself and could just as well unset.
   *
   * It lives on the repository because that is the one door every removal in the
   * product passes through, and because the fact it refuses is a fact about the
   * row. Cluster teardown does not come through here — the applications rows go
   * with their cluster by `ON DELETE CASCADE`, so nothing that legitimately
   * destroys the underlying thing is blocked.
   */
  private async assertNotAProjection(id: string): Promise<void> {
    const row = await this.repository.findOne({
      where: { id },
      select: { id: true, slug: true, ownerKind: true, ownerRef: true },
    });
    if (!row || !isPlatformOwned(row)) return;
    const declaredBy = row.ownerRef ? ` (declared by ${row.ownerRef})` : '';
    throw new ForbiddenException({
      statusCode: 403,
      code: PROJECTION_NOT_REMOVABLE_CODE,
      message:
        `'${row.slug}' was installed by the platform bootstrap${declaredBy}. ` +
        'Flui mirrors it here so it can be read; it does not own its lifecycle. ' +
        'Remove it where it was declared, not from this list.',
    });
  }

  /** Who else lives in an application's namespace on its cluster: slug and ownership only. */
  async findNamespaceNeighbours(
    clusterId: string,
    k8sNamespace: string,
  ): Promise<
    Array<
      Pick<ApplicationEntity, 'slug' | 'userId' | 'projectId' | 'k8sNamespace'>
    >
  > {
    return this.repository.find({
      where: { clusterId, k8sNamespace, deletedAt: IsNull() },
      select: { slug: true, userId: true, projectId: true, k8sNamespace: true },
      withDeleted: false,
    });
  }

  /** What each application of a namespace declares it runs, for sharing a guest area among them. */
  async findAreaMembers(
    clusterId: string,
    k8sNamespace: string,
  ): Promise<
    Array<
      Pick<
        ApplicationEntity,
        'id' | 'resources' | 'replicas' | 'scaling' | 'companions' | 'pooler'
      >
    >
  > {
    return this.repository.find({
      where: { clusterId, k8sNamespace, deletedAt: IsNull() },
      select: {
        id: true,
        resources: true,
        replicas: true,
        scaling: true,
        companions: true,
        pooler: true,
      },
    });
  }

  async findUdpPortHolders(
    clusterId: string,
  ): Promise<Array<Pick<ApplicationEntity, 'id' | 'slug' | 'udpPorts'>>> {
    return this.repository.find({
      where: { clusterId, udpPorts: Not(IsNull()), deletedAt: IsNull() },
      select: { id: true, slug: true, udpPorts: true },
    });
  }

  async findActiveByCluster(clusterId: string): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: [
        { clusterId, status: ApplicationStatus.RUNNING, deletedAt: IsNull() },
        { clusterId, status: ApplicationStatus.DEGRADED, deletedAt: IsNull() },
      ],
      relations: ['appResources'],
    });
  }

  async existsBySlug(slug: string): Promise<boolean> {
    const count = await this.repository.count({ where: { slug } });
    return count > 0;
  }

  /**
   * Everything whose recorded status is worth checking against the cluster.
   *
   * Wider than "active", and kept apart from it: `findAllActive` decides who
   * gets an OpenBao unseal and whose volumes are snapshotted, and a failed
   * application should get neither — but it should still be looked at, or it
   * stays `failed` long after it started serving.
   */
  async findObservable(): Promise<ApplicationEntity[]> {
    const observed = await this.repository.find({
      where: OBSERVABLE_STATUSES.map((status) => ({
        status,
        deletedAt: IsNull(),
      })),
    });
    return [...observed, ...(await this.findOrphanedUpdates())];
  }

  async findObservableByCluster(
    clusterId: string,
  ): Promise<ApplicationEntity[]> {
    const observed = await this.repository.find({
      where: OBSERVABLE_STATUSES.map((status) => ({
        clusterId,
        status,
        deletedAt: IsNull(),
      })),
      relations: ['appResources'],
    });
    return [...observed, ...(await this.findOrphanedUpdates(clusterId))];
  }

  /**
   * Apps that read `updating` with nothing updating them.
   *
   * `updating` is left out of the periodic check so a deploy in progress is
   * never second-guessed. But a deploy that died half-way — the API restarted
   * under it, its job was lost — leaves the word behind with no one left to
   * change it, and until somebody opens the app the list says `updating` for
   * ever. Once no operation on the app is in flight and the status has been
   * still for a while, the cluster is asked like any other.
   */
  async isOrphanedUpdate(id: string): Promise<boolean> {
    return (await this.findOrphanedUpdates(undefined, id)).length > 0;
  }

  async findOrphanedUpdates(
    clusterId?: string,
    id?: string,
  ): Promise<ApplicationEntity[]> {
    const query = this.repository
      .createQueryBuilder('app')
      .leftJoinAndSelect('app.appResources', 'appResources')
      .where('app.status = :updating', { updating: ApplicationStatus.UPDATING })
      .andWhere('app.deletedAt IS NULL')
      .andWhere(`app."updatedAt" < now() - make_interval(mins => :minutes)`, {
        minutes: ORPHANED_UPDATE_AFTER_MINUTES,
      })
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM infrastructure_operations op
          WHERE op."resourceId" = app.id::text
            AND op.status IN ('PENDING', 'IN_PROGRESS')
        )`,
      );
    if (clusterId) query.andWhere('app.clusterId = :clusterId', { clusterId });
    if (id) query.andWhere('app.id = :id', { id });
    return query.getMany();
  }

  async findAllActive(): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: [
        { status: ApplicationStatus.RUNNING, deletedAt: IsNull() },
        { status: ApplicationStatus.DEGRADED, deletedAt: IsNull() },
      ],
    });
  }

  /**
   * All GIT_BUILD apps that are active (RUNNING or DEGRADED) and not
   * soft-deleted. Used by the GHCR pull secret refresh job.
   */
  async findActiveGitBuildApps(): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: [
        {
          sourceType: ApplicationSourceType.GIT_BUILD,
          status: ApplicationStatus.RUNNING,
          deletedAt: IsNull(),
        },
        {
          sourceType: ApplicationSourceType.GIT_BUILD,
          status: ApplicationStatus.DEGRADED,
          deletedAt: IsNull(),
        },
      ],
    });
  }

  /**
   * Apps currently waiting for their GitHub Actions build to finish.
   * Used by the background build watcher to poll GitHub and transition
   * them into PROVISIONING (or FAILED on error / timeout).
   */
  async findAwaitingBuild(): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: {
        status: ApplicationStatus.AWAITING_BUILD,
        deletedAt: IsNull(),
      },
    });
  }

  async findLiveGitBuildApps(): Promise<ApplicationEntity[]> {
    return (
      this.repository
        .createQueryBuilder('app')
        .where('app.deletedAt IS NULL')
        .andWhere('app.status IN (:...statuses)', {
          statuses: [
            ApplicationStatus.RUNNING,
            ApplicationStatus.DEGRADED,
            ApplicationStatus.UPDATING,
          ],
        })
        .andWhere('app.sourceType = :sourceType', {
          sourceType: ApplicationSourceType.GIT_BUILD,
        })
        .andWhere(`app."sourceConfig"->>'repositoryId' IS NOT NULL`)
        .andWhere('app.userId IS NOT NULL')
        // Only apps that opted into continuous auto-deploy are polled for new
        // commits; the initial deploy runs via the AWAITING_BUILD path, which is
        // not gated here.
        .andWhere('app.deployOnPush = true')
        .getMany()
    );
  }

  /**
   * The webhook token already in use for a repository, if any application bound to it holds one.
   *
   * `FLUI_WEBHOOK_TOKEN` is a *repository* secret, and the application rows are what the webhook
   * compares it against. Minting a fresh one and storing it on only the new applications leaves
   * every older application of the same repository holding a token GitHub no longer sends: its
   * next push is answered with a 401 and its auto-deploy stops, silently, because the build
   * watcher only reconciles applications that are AWAITING_BUILD.
   */
  async findWebhookTokenForRepository(
    repositoryId: string,
  ): Promise<string | null> {
    const row = await this.repository
      .createQueryBuilder('app')
      .where('app.deletedAt IS NULL')
      .andWhere(`app."sourceConfig"->>'repositoryId' = :repositoryId`, {
        repositoryId,
      })
      .andWhere('app.webhookToken IS NOT NULL')
      .orderBy('app.createdAt', 'ASC')
      .getOne();
    return row?.webhookToken ?? null;
  }

  /**
   * Applications on a given cluster that were installed via the catalog as a
   * building block with the given slug (e.g. "postgresql", "valkey"). Used by
   * the catalog dependency resolver to offer reusable instances to apps whose
   * manifest declares a `dependencies[]` with `reuseExisting: true`.
   */
  async findBuildingBlocksByCatalogSlug(
    clusterId: string,
    catalogSlug: string,
  ): Promise<ApplicationEntity[]> {
    return this.repository
      .createQueryBuilder('app')
      .where('app.clusterId = :clusterId', { clusterId })
      .andWhere('app.deletedAt IS NULL')
      .andWhere('app.status IN (:...statuses)', {
        statuses: [ApplicationStatus.RUNNING, ApplicationStatus.DEGRADED],
      })
      .andWhere(`app.labels->>'flui.cloud/app-type' = :type`, {
        type: 'building-block',
      })
      .andWhere(`app.labels->>'flui.cloud/catalog-app' = :slug`, {
        slug: catalogSlug,
      })
      .orderBy('app.createdAt', 'DESC')
      .getMany();
  }

  async findByCatalogInstall(installId: string): Promise<ApplicationEntity[]> {
    return this.repository
      .createQueryBuilder('app')
      .where('app.deletedAt IS NULL')
      .andWhere(`app.labels->>'flui.cloud/catalog-install' = :id`, {
        id: installId,
      })
      .orderBy('app.createdAt', 'ASC')
      .getMany();
  }
}
