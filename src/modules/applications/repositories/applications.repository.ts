import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  Repository as TypeOrmRepository,
  In,
  IsNull,
  Not,
} from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { takeTurn } from '../../common/leadership/take-turns';
import { joinInstance } from '../../stacks/repositories/join-instance';
import { isLeaving, LEAVING_STATUSES } from '../services/release-gate.core';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationEnvVar } from '../interfaces/source-config.interface';
import { RepositoryEntity } from '../../repositories/entities/repository.entity';
import { OWN_TOKEN_PREFIX } from '../../repositories/services/webhook-secret';
import { ImageEntity } from '../../image-registry/entities/image.entity';
import { isPlatformOwned } from '../constants/app-provenance';
import type { LastReleaseDto } from '../dto/superseded-build.dto';
import { AppEventType } from '../enums/app-event-type.enum';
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

/** Whether the periodic check looks at one with this status by itself. */
export const isObservable = (status: ApplicationStatus): boolean =>
  (OBSERVABLE_STATUSES as readonly ApplicationStatus[]).includes(status);

/** How long an app may read `updating` before an absent deploy is believed. */
export const ORPHANED_UPDATE_AFTER_MINUTES = 1;

function tagged(imageName: string): { prefix: string; length: number } {
  const prefix = `${imageName.toLowerCase()}:`;
  return { prefix, length: prefix.length };
}

@Injectable()
export class ApplicationsRepository {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly repository: TypeOrmRepository<ApplicationEntity>,
  ) {}

  async create(data: Partial<ApplicationEntity>): Promise<ApplicationEntity> {
    const entity = this.repository.create(data);
    return entity.stackInstanceId
      ? joinInstance(this.repository, entity)
      : this.repository.save(entity);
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

  /** For what an application left outside Flui, which may outlast it. */
  async findEvenDeleted(id: string): Promise<ApplicationEntity | null> {
    return this.repository.findOne({ where: { id } });
  }

  /** With the stack, which tells a permanent copy still being made from a finished one. */
  async findWithStack(id: string): Promise<ApplicationEntity | null> {
    return this.repository.findOne({
      where: { id, deletedAt: IsNull() },
      relations: { stack: true },
    });
  }

  async findByIdsLite(ids: string[]): Promise<ApplicationEntity[]> {
    if (ids.length === 0) return [];
    return this.repository.findBy({ id: In(ids), deletedAt: IsNull() });
  }

  /** Other applications that run, or ran, an image of this package. */
  async findOthersWithImage(
    applicationId: string,
    imageName: string,
  ): Promise<ApplicationEntity[]> {
    const named = (column: string) =>
      `split_part(split_part(${column}, '@', 1), ':', 1) = :imageName`;
    return this.repository
      .createQueryBuilder('app')
      .where('app.id <> :applicationId', { applicationId })
      .andWhere('app.deletedAt IS NULL')
      .andWhere(
        `(${named('app.imageRef')} OR EXISTS (SELECT 1 FROM app_revisions r WHERE r."applicationId" = app.id AND ${named('r."imageRef"')}))`,
        { imageName },
      )
      .getMany();
  }

  async findWithProject(ids: string[]): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: { id: In(ids), deletedAt: IsNull() },
      relations: ['project'],
    });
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
      /** Leaves out what was made for a temporary instance. */
      permanent?: boolean;
    },
  ): Promise<ApplicationEntity[]> {
    const where: Record<string, any> = { clusterId, deletedAt: IsNull() };
    if (filters?.permanent) {
      where.stackInstanceId = IsNull();
    }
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
    // `deletedAt: null` is a retired row being taken over, not a late write.
    if (data.status === undefined || data.deletedAt === null) {
      await this.repository.update(id, data);
    } else {
      await this.updateUnlessDeleting(id, data);
    }
    return this.findById(id);
  }

  /** Changes the variables as they are stored now, with nobody else writing them meanwhile. */
  async changeEnv(
    id: string,
    change: (env: ApplicationEnvVar[]) => ApplicationEnvVar[],
  ): Promise<void> {
    await this.repository.manager.transaction(async (manager) => {
      const row = await manager.findOne(ApplicationEntity, {
        where: { id },
        select: { id: true, env: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) return;
      await manager.update(ApplicationEntity, id, {
        env: change(row.env ?? []),
      });
    });
  }

  async updateStatus(id: string, status: ApplicationStatus): Promise<void> {
    await this.updateUnlessDeleting(id, { status });
  }

  /**
   * An application being deleted has one way forward: gone. Work that was
   * already running when the deletion was asked for ends here, and must not
   * write it back to life. False when nothing was written.
   */
  async updateUnlessDeleting(
    id: string,
    data: Partial<ApplicationEntity>,
  ): Promise<boolean> {
    const result = await this.repository.update(
      { id, deletedAt: IsNull(), status: Not(In(LEAVING_STATUSES)) },
      data,
    );
    return result?.affected !== 0;
  }

  /**
   * Marks the application for deletion and raises its generation, so every
   * deploy already queued is out of date. False when it was marked already.
   */
  async beginDeletion(id: string, manager?: EntityManager): Promise<boolean> {
    const rows = manager?.getRepository(ApplicationEntity) ?? this.repository;
    const result = await rows.update(
      { id, deletedAt: IsNull(), status: Not(In(LEAVING_STATUSES)) },
      {
        status: ApplicationStatus.DELETING,
        desiredImageGeneration: () => '"desiredImageGeneration" + 1',
      },
    );
    return result?.affected !== 0;
  }

  /** The one way back out of a deletion: a person asked the operation to stop. */
  async abandonDeletion(id: string): Promise<void> {
    await this.repository.update(
      { id, deletedAt: IsNull(), status: ApplicationStatus.DELETING },
      { status: ApplicationStatus.FAILED },
    );
  }

  async isBeingDeleted(id: string): Promise<boolean> {
    const row = await this.repository.findOne({
      where: { id },
      select: { id: true, status: true, deletedAt: true },
    });
    return !row || !!row.deletedAt || isLeaving(row.status);
  }

  async findBeingDeleted(): Promise<ApplicationEntity[]> {
    return this.repository.find({
      where: { status: ApplicationStatus.DELETING, deletedAt: IsNull() },
      order: { updatedAt: 'ASC' },
    });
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

  /** For a mirrored platform app that discovery found gone from its cluster. */
  async forgetProjection(id: string): Promise<void> {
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
   * Apps that read `updating` or `rolling_back` with nothing working on them.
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
      .where('app.status IN (:...moving)', {
        moving: [ApplicationStatus.UPDATING, ApplicationStatus.ROLLING_BACK],
      })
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
        // Only apps that opted into continuous auto-deploy are polled for new
        // commits; the initial deploy runs via the AWAITING_BUILD path, which is
        // not gated here.
        .andWhere('app.deployOnPush = true')
        // A temporary instance runs the version it was asked for.
        .andWhere('app.stackInstanceId IS NULL')
        .getMany()
    );
  }

  /**
   * Images Flui recorded as built from a branch, the latest run first. Those
   * with no run on record come last: older installations did not keep it.
   * Applications since deleted count too: their images are why this is asked.
   */
  async findBuiltImageRefs(
    imageName: string,
    branch: string,
  ): Promise<string[]> {
    const { manager } = this.repository;
    const { prefix, length } = tagged(imageName);
    const builds = await manager
      .getRepository(AppBuildEntity)
      .createQueryBuilder('b')
      .where('LEFT(LOWER(b.imageRef), :length) = :prefix', { length, prefix })
      .andWhere('b.branch = :branch', { branch })
      .andWhere('b.status = :completed', {
        completed: AppBuildStatus.COMPLETED,
      })
      .andWhere('b.externalRunId IS NOT NULL')
      .andWhere(`(b.refType IS NULL OR b.refType <> 'tag')`)
      .andWhere(`(b.event IS NULL OR b.event NOT LIKE 'pull_request%')`)
      .orderBy('LENGTH(b.externalRunId)', 'DESC')
      .addOrderBy('b.externalRunId', 'DESC')
      .limit(100)
      .getMany();
    const images = await manager
      .getRepository(ImageEntity)
      .createQueryBuilder('image')
      .where('LEFT(LOWER(image.imageRef), :length) = :prefix', {
        length,
        prefix,
      })
      .andWhere('image.branch = :branch', { branch })
      .orderBy('image.createdAt', 'DESC')
      .limit(100)
      .getMany();
    return [...new Set([...builds, ...images].map((built) => built.imageRef!))];
  }

  /** The release each application runs, and the name of whoever asked for it. */
  async findLastReleases(ids: string[]): Promise<Map<string, LastReleaseDto>> {
    if (ids.length === 0) return new Map();
    const rows: (LastReleaseDto & { id: string })[] =
      await this.repository.manager.query(
        `SELECT app.id, rev."createdAt" AS at, rev."eventType" = $2 AS rollback,
                rev."changeMetadata"->>'origin' AS origin,
                COALESCE(u."displayName", u.name) AS by
           FROM applications app
           JOIN app_revisions rev ON rev.id::text = app."currentRevisionId"::text
           LEFT JOIN users u ON u.id::text = rev."deployedBy"
          WHERE app.id = ANY($1::uuid[])`,
        [ids, AppEventType.ROLLBACK],
      );
    return new Map(rows.map(({ id, ...release }) => [id, release]));
  }

  /** The names of the applications, deleted ones too, that built images under a name. */
  async findAppNamesBuilding(imageName: string): Promise<string[]> {
    const { prefix, length } = tagged(imageName);
    const rows: { name: string }[] = await this.repository.manager.query(
      `SELECT DISTINCT app.name FROM applications app
        WHERE app.id IN (
          SELECT b."applicationId" FROM app_builds b
            WHERE LEFT(LOWER(b."imageRef"), $1) = $2
          UNION
          SELECT i."appId" FROM images i
            WHERE LEFT(LOWER(i."imageRef"), $1) = $2)
        ORDER BY app.name`,
      [length, prefix],
    );
    return rows.map((row) => row.name);
  }

  /**
   * Applications of a GitHub repository, whoever connected it, that expect the
   * one webhook secret it used to have. Deleted ones are included.
   */
  async findSharingWebhookSecret(
    repositoryFullName: string,
  ): Promise<ApplicationEntity[]> {
    return this.repository
      .createQueryBuilder('app')
      .innerJoin(
        RepositoryEntity,
        'repo',
        `repo.id::text = app."sourceConfig"->>'repositoryId'`,
      )
      .where('LOWER(repo.repositoryFullName) = LOWER(:repositoryFullName)', {
        repositoryFullName,
      })
      .andWhere('app.webhookToken IS NOT NULL')
      .andWhere('app.webhookToken NOT LIKE :own', {
        own: `${OWN_TOKEN_PREFIX}%`,
      })
      .orderBy('app.createdAt', 'ASC')
      .getMany();
  }

  /**
   * One at a time per repository, whoever connected it: GitHub and the
   * applications must end up with the same value.
   */
  async withRepositorySecrets<T>(
    repositoryFullName: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const turn = await takeTurn(
      this.repository.manager.connection,
      `repository-secrets:${repositoryFullName.toLowerCase()}`,
      work,
    );
    if (turn.ran) return turn.result;
    throw new ConflictException(
      `Flui is still changing the secrets of ${repositoryFullName} for somebody else. Nothing was changed; try again in a minute.`,
    );
  }

  /**
   * One at a time per application: two builds that finish together are judged
   * one after the other. Never ask GitHub anything in here, and never take it
   * while holding the secrets of a repository.
   */
  async withAppTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = await takeTurn(
      this.repository.manager.connection,
      `application-build:${id}`,
      work,
    );
    if (turn.ran) return turn.result;
    throw new ConflictException(
      'Another build of this application is still being handled. Try again in a minute.',
    );
  }

  /** Leaves alone an application that got a secret of its own in the meantime. */
  async replaceSharedWebhookToken(ids: string[], token: string): Promise<void> {
    await this.repository
      .createQueryBuilder()
      .update()
      .set({ webhookToken: token })
      .where('id IN (:...ids)', { ids })
      .andWhere('"webhookToken" NOT LIKE :own', {
        own: `${OWN_TOKEN_PREFIX}%`,
      })
      .execute();
  }

  /**
   * Applications on a given cluster that were installed via the catalog as a
   * building block with the given slug (e.g. "postgresql", "valkey"). Used by
   * the catalog dependency resolver to offer reusable instances to apps whose
   * manifest declares a `dependencies[]` with `reuseExisting: true`. Those of
   * a temporary instance are never offered: they go away with it.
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
      .andWhere('app.stackInstanceId IS NULL')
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
