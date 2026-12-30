import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  FindOneOptions,
  In,
  IsNull,
  Not,
  Repository as TypeOrmRepository,
} from 'typeorm';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { AppEventType, AppEventActor } from '../enums/app-event-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import {
  ApplicationSourceConfig,
  ApplicationEnvVar,
  ApplicationResources,
} from '../interfaces/source-config.interface';
import type { ContainerImage } from '../utils/image-digest.util';

export interface CreateAuditEventData {
  applicationId: string;
  eventType: AppEventType;
  actor?: AppEventActor;
  changeMetadata?: Record<string, unknown>;
  // Deploy/Rollback specific
  revisionNumber?: number;
  imageRef?: string;
  commitSha?: string;
  chartVersion?: string;
  sourceConfigSnapshot?: ApplicationSourceConfig;
  envSnapshot?: ApplicationEnvVar[];
  resourcesSnapshot?: ApplicationResources;
  replicas?: number;
  status?: ApplicationStatus;
  errorMessage?: string;
  deployedBy?: string;
  operationId?: string;
  buildId?: string | null;
  k8sResourceHashes?: Record<string, string>;
  rollbackReason?: string;
  imageDigest?: string | null;
  containerImages?: ContainerImage[] | null;
  configurationSealed?: string | null;
  recordsImage?: boolean;
}

/** An image a revision ran, by content when that is known and by its tag otherwise. */
export interface RevisionImage {
  imageRef: string;
  imageDigest: string | null;
}

export interface UnreadImage {
  revisionId: string;
  applicationId: string;
  /** Attempts already made. */
  reads: number;
}

const IMAGE_READS = 6;

@Injectable()
export class AppRevisionsRepository {
  constructor(
    @InjectRepository(AppRevisionEntity)
    private readonly repository: TypeOrmRepository<AppRevisionEntity>,
  ) {}

  async create(data: Partial<AppRevisionEntity>): Promise<AppRevisionEntity> {
    const entity = this.repository.create(data);
    return this.repository.save(entity);
  }

  async createAuditEvent(
    data: CreateAuditEventData,
  ): Promise<AppRevisionEntity> {
    return this.repository.save(this.eventOf(data));
  }

  /** A release takes the next number while no other release of the application is taking one. */
  async createRelease(
    data: Omit<CreateAuditEventData, 'revisionNumber'>,
  ): Promise<AppRevisionEntity> {
    return this.repository.manager.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `app-revision:${data.applicationId}`,
      ]);
      const [{ next }] = await manager.query(
        `SELECT COALESCE(MAX("revisionNumber"), 0) + 1 AS next FROM app_revisions WHERE "applicationId" = $1`,
        [data.applicationId],
      );
      return manager.save(
        AppRevisionEntity,
        this.eventOf({ ...data, revisionNumber: Number(next) }),
      );
    });
  }

  private eventOf(data: CreateAuditEventData): AppRevisionEntity {
    return this.repository.create({
      applicationId: data.applicationId,
      eventType: data.eventType,
      actor: data.actor ?? null,
      changeMetadata: data.changeMetadata ?? {},
      revisionNumber: data.revisionNumber ?? null,
      imageRef: data.imageRef,
      commitSha: data.commitSha,
      chartVersion: data.chartVersion,
      sourceConfigSnapshot:
        data.sourceConfigSnapshot ?? ({} as ApplicationSourceConfig),
      envSnapshot: data.envSnapshot ?? [],
      resourcesSnapshot: data.resourcesSnapshot ?? ({} as ApplicationResources),
      replicas: data.replicas,
      status: data.status ?? ApplicationStatus.RUNNING,
      errorMessage: data.errorMessage,
      deployedBy: data.deployedBy,
      operationId: data.operationId,
      buildId: data.buildId ?? null,
      k8sResourceHashes: data.k8sResourceHashes ?? {},
      rollbackReason: data.rollbackReason,
      imageDigest: data.imageDigest ?? null,
      containerImages: data.containerImages ?? null,
      configurationSealed: data.configurationSealed ?? null,
      recordsImage: data.recordsImage ?? null,
    });
  }

  async findById(id: string): Promise<AppRevisionEntity | null> {
    return this.repository.findOne({ where: { id } });
  }

  async findOne(
    options: FindOneOptions<AppRevisionEntity>,
  ): Promise<AppRevisionEntity | null> {
    return this.repository.findOne(options);
  }

  async findByApplicationId(
    applicationId: string,
  ): Promise<AppRevisionEntity[]> {
    return this.repository.find({
      where: { applicationId },
      order: { createdAt: 'DESC' },
    });
  }

  // Returns only DEPLOY and ROLLBACK events (numbered revisions), ordered by revisionNumber DESC
  async findDeployRevisions(
    applicationId: string,
  ): Promise<AppRevisionEntity[]> {
    return this.repository.find({
      where: [
        { applicationId, eventType: AppEventType.DEPLOY },
        { applicationId, eventType: AppEventType.ROLLBACK },
      ],
      order: { revisionNumber: 'DESC' },
    });
  }

  // Returns all audit events ordered by createdAt DESC with optional pagination
  async findAllEvents(
    applicationId: string,
    options?: {
      eventType?: AppEventType;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ events: AppRevisionEntity[]; total: number }> {
    const where: Record<string, unknown> = { applicationId };
    if (options?.eventType) {
      where['eventType'] = options.eventType;
    }

    const [events, total] = await this.repository.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      take: options?.limit ?? 50,
      skip: options?.offset ?? 0,
    });

    return { events, total };
  }

  async findByApplicationIdAndRevisionNumber(
    applicationId: string,
    revisionNumber: number,
  ): Promise<AppRevisionEntity | null> {
    return this.repository.findOne({
      where: { applicationId, revisionNumber },
    });
  }

  async getLatestRevision(
    applicationId: string,
  ): Promise<AppRevisionEntity | null> {
    return this.repository.findOne({
      where: {
        applicationId,
        revisionNumber: Not(IsNull()),
      },
      order: { revisionNumber: 'DESC' },
    });
  }

  async sealedConfigurationOf(id: string): Promise<string | null> {
    const row = await this.repository.findOne({
      where: { id },
      select: { id: true, configurationSealed: true },
    });
    return row?.configurationSealed ?? null;
  }

  async findByOperations(operationIds: string[]): Promise<AppRevisionEntity[]> {
    if (!operationIds.length) return [];
    return this.repository.find({
      where: { operationId: In(operationIds) },
      order: { createdAt: 'ASC' },
    });
  }

  /** The image that runs now and those of the releases before it, newest first. */
  async findImagesToKeep(
    applicationId: string,
    earlier: number,
  ): Promise<RevisionImage[]> {
    const wanted = earlier + 1;
    const rows: RevisionImage[] = await this.repository.query(
      `SELECT "imageRef", "imageDigest" FROM app_revisions
        WHERE "applicationId" = $1 AND "revisionNumber" IS NOT NULL
          AND "imageRef" IS NOT NULL AND status <> 'failed'
        GROUP BY "imageRef", "imageDigest"
        ORDER BY MAX("revisionNumber") DESC
        LIMIT $2`,
      [applicationId, wanted * 3],
    );
    const seen = new Set<string>();
    return rows
      .filter(({ imageRef, imageDigest }) => {
        const content = imageDigest ?? imageRef;
        return !seen.has(content) && seen.add(content);
      })
      .slice(0, wanted);
  }

  /** What each numbered revision ran, and nothing else of it. */
  async findImagesOfRevisions(
    applicationId: string,
  ): Promise<
    Pick<
      AppRevisionEntity,
      'revisionNumber' | 'imageRef' | 'imageDigest' | 'createdAt'
    >[]
  > {
    return this.repository.find({
      where: { applicationId, revisionNumber: Not(IsNull()) },
      select: {
        id: true,
        revisionNumber: true,
        imageRef: true,
        imageDigest: true,
        createdAt: true,
      },
      order: { revisionNumber: 'DESC' },
    });
  }

  /**
   * Releases in use whose exact image is not known yet. A cluster may be away
   * or the application without a running copy, so each is tried a few times,
   * after ten minutes, then forty, and so on for about two days.
   */
  async findUnreadImages(limit: number): Promise<UnreadImage[]> {
    return this.repository.query(
      `SELECT r.id AS "revisionId", a.id AS "applicationId",
              COALESCE(r."imageDigestReads", 0)::int AS reads
         FROM applications a JOIN app_revisions r ON r.id = a."currentRevisionId"
        WHERE a."deletedAt" IS NULL AND a.status = 'running'
          AND r."imageRef" IS NOT NULL AND r."imageDigest" IS NULL
          AND COALESCE(r."imageDigestReads", 0) < $2
          AND (r."imageDigestCheckedAt" IS NULL OR r."imageDigestCheckedAt" <
               now() - interval '10 minutes' * power(4, r."imageDigestReads" - 1))
        ORDER BY reads, r."createdAt" DESC
        LIMIT $1`,
      [limit, IMAGE_READS],
    );
  }

  /** False when another copy of the API is making this attempt, or has. */
  async claimImageRead(id: string, reads: number): Promise<boolean> {
    const { affected } = await this.repository.update(
      {
        id,
        imageDigest: IsNull(),
        imageDigestReads: reads === 0 ? IsNull() : reads,
      },
      { imageDigestCheckedAt: new Date(), imageDigestReads: reads + 1 },
    );
    return affected === 1;
  }

  /**
   * Empties the configuration of the revisions an application has long moved
   * past. Kept: the one in use, the newest `margin`, and the newest of each of
   * the `images` a rollback returns to.
   */
  async forgetConfigurations(images: number, margin: number): Promise<number> {
    const [, emptied] = await this.repository.query(
      `WITH numbered AS (
         SELECT id, "applicationId", "revisionNumber", status,
                COALESCE("imageDigest", "imageRef") AS content,
                "configurationSealed" IS NOT NULL AS sealed,
                ROW_NUMBER() OVER (PARTITION BY "applicationId"
                  ORDER BY "revisionNumber" DESC) AS place
           FROM app_revisions WHERE "revisionNumber" IS NOT NULL
       ), returnable AS (
         SELECT "applicationId", MAX("revisionNumber") AS newest,
                ROW_NUMBER() OVER (PARTITION BY "applicationId"
                  ORDER BY MAX("revisionNumber") DESC) AS place
           FROM numbered WHERE status <> 'failed' AND content IS NOT NULL
          GROUP BY "applicationId", content
       )
       UPDATE app_revisions r SET "configurationSealed" = NULL
         FROM numbered n
        WHERE n.id = r.id AND n.sealed AND n.place > $2
          AND NOT EXISTS (SELECT 1 FROM applications a
                WHERE a."currentRevisionId" = r.id)
          AND NOT EXISTS (SELECT 1 FROM returnable k
                WHERE k."applicationId" = n."applicationId"
                  AND k.newest = n."revisionNumber" AND k.place <= $1)`,
      [images, margin],
    );
    return emptied;
  }

  /** Written only while that release is still the one in use: a newer one may have replaced what was read. */
  async recordImageRead(
    id: string,
    read: Pick<AppRevisionEntity, 'imageDigest' | 'containerImages'>,
    app: { id: string; desiredImageGeneration: number },
  ): Promise<boolean> {
    const { affected } = await this.repository
      .createQueryBuilder()
      .update()
      .set(read)
      .where('id = :id AND "imageDigest" IS NULL', { id })
      .andWhere(
        `EXISTS (SELECT 1 FROM applications a WHERE a.id = :appId
           AND a."currentRevisionId" = :id
           AND a."desiredImageGeneration" = :generation)`,
        { appId: app.id, generation: app.desiredImageGeneration },
      )
      .execute();
    return affected === 1;
  }

  async update(
    id: string,
    data: Partial<AppRevisionEntity>,
  ): Promise<AppRevisionEntity> {
    await this.repository.update(id, data);
    return this.findById(id);
  }
}
