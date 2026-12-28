import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { FluiRegistryClientService } from '../../flui-registry/services/flui-registry-client.service';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { isOwnFluiImageRef } from '../../flui-registry/registry-image';
import { takeTurn } from '../../common/leadership/take-turns';
import { PromotedFrom } from '../interfaces/promoted-from.interface';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { ApplicationEntity } from '../entities/application.entity';
import {
  AppRevisionsRepository,
  CreateAuditEventData,
  UnreadImage,
} from '../repositories/app-revisions.repository';
import {
  digestIn,
  pinnedTo,
  RunningImages,
  runningImages,
  sameTag,
  tagOf,
  withoutDigest,
} from '../utils/image-digest.util';
import {
  configurationOf,
  RevisionConfiguration,
} from './revision-configuration.core';

/** Applications read in one pass, one after the other. */
const READ_AT_ONCE = 10;

/** Whole configurations kept past the revisions a rollback returns to. */
const CONFIGURATIONS_BEYOND = 20;

type Recorded = Pick<
  CreateAuditEventData,
  | 'imageDigest'
  | 'containerImages'
  | 'configurationSealed'
  | 'recordsImage'
  | 'buildId'
  | 'commitSha'
>;

interface Released {
  imageRef: string | undefined;
  buildId?: string | null;
  /** The revision a rollback went back to. */
  rolledBackTo?: number;
  promotedFrom?: PromotedFrom;
  kubeconfig: string;
}

/**
 * What a revision keeps besides its settings: the exact image that ran, the
 * build it came from and the whole configuration. A deploy never fails because
 * one of these could not be found: it stays unknown, and what needs it refuses.
 */
@Injectable()
export class RevisionRecordService {
  private readonly logger = new Logger(RevisionRecordService.name);
  private reading = false;
  private holding = false;

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(AppBuildEntity)
    private readonly builds: Repository<AppBuildEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly revisions: AppRevisionsRepository,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly registry: FluiRegistryClientService,
  ) {}

  /** The facts of a release that has just settled. */
  async of(
    app: ApplicationEntity,
    released: Released,
  ): Promise<Recorded & { promotedFrom?: PromotedFrom }> {
    const [images, origin, configurationSealed] = await Promise.all([
      this.orNothing(app, 'its running image', () =>
        this.read(app, released.imageRef, released.kubeconfig),
      ),
      this.orNothing(app, 'its build', () => this.originOf(app, released)),
      this.orNothing(app, 'its configuration', async () =>
        this.encryption.encrypt(JSON.stringify(configurationOf(app))),
      ),
    ]);
    return {
      imageDigest: images?.digest ?? null,
      containerImages: images?.containers.length ? images.containers : null,
      configurationSealed,
      recordsImage: true,
      ...origin,
    };
  }

  async configurationAt(
    revisionId: string,
  ): Promise<RevisionConfiguration | null> {
    const sealed = await this.revisions.sealedConfigurationOf(revisionId);
    if (!sealed) return null;
    return JSON.parse(this.encryption.decrypt(sealed));
  }

  /**
   * The reference a release of this image is made with. In the instance's own
   * registry a tag is cleaned up after a few builds, and an application that
   * goes by it could not start on another server, so it goes by the content.
   */
  async releasable(
    app: ApplicationEntity,
    imageRef: string,
    builtDigest?: string | null,
  ): Promise<string> {
    if (!this.goesByOwnTag(app, imageRef)) return imageRef;
    const digest = await this.orNothing(app, 'its image', async () => {
      if (builtDigest || !sameTag(app.imageRef, imageRef)) {
        return this.registry.digestOfTag(app.id, tagOf(imageRef));
      }
      // The image that runs, released again for its settings: same content.
      const running = app.currentRevisionId
        ? await this.revisions.findById(app.currentRevisionId)
        : null;
      return sameTag(running?.imageRef, imageRef) && running?.imageDigest
        ? running.imageDigest
        : this.registry.heldDigestOfTag(app.id, tagOf(imageRef));
    });
    return pinnedTo(imageRef, digest ?? builtDigest);
  }

  /** The reference a rollback to this revision runs. */
  async imageOf(
    app: ApplicationEntity,
    revision: Pick<AppRevisionEntity, 'imageRef' | 'imageDigest'>,
  ): Promise<string | undefined> {
    const { imageRef, imageDigest } = revision;
    if (!imageRef) return undefined;
    if (imageDigest || !this.goesByOwnTag(app, imageRef)) {
      return pinnedTo(imageRef, imageDigest);
    }
    const digest = await this.orNothing(app, 'its earlier image', () =>
      this.registry.heldDigestOfTag(app.id, tagOf(imageRef)),
    );
    return pinnedTo(imageRef, digest);
  }

  private goesByOwnTag(app: ApplicationEntity, imageRef: string): boolean {
    return (
      !!app.imageRegistryHost &&
      !digestIn(imageRef) &&
      isOwnFluiImageRef(imageRef, app.imageRegistryHost, app.id)
    );
  }

  /**
   * Keeps the instance's registry from cleaning up the image in use and those
   * a rollback returns to, whatever happens to their tags. Chosen and held in
   * one turn: a pass that chose earlier would let go of what a newer release
   * has just held.
   */
  async holdImages(
    app: Pick<ApplicationEntity, 'id' | 'name' | 'imageRegistryHost'>,
  ): Promise<void> {
    const host = app.imageRegistryHost;
    if (!host) return;
    try {
      const turn = await takeTurn(
        this.applications.manager.connection,
        `application-images:${app.id}`,
        async () => {
          const images = await this.revisions.findImagesToKeep(
            app.id,
            this.registry.versionsKept,
          );
          await this.registry.hold(
            app.id,
            images
              .filter(({ imageRef }) => imageRef.startsWith(`${host}/`))
              .map(
                ({ imageRef, imageDigest }) =>
                  imageDigest ?? digestIn(imageRef) ?? tagOf(imageRef),
              ),
          );
        },
      );
      if (!turn.ran) throw new Error('another pass is still holding them');
    } catch (err) {
      this.logger.warn(
        `[revision] images of ${app.name} not held in the registry: ${messageOf(err)}`,
      );
    }
  }

  @Cron(process.env.FLUI_REGISTRY_HOLD_CRON || CronExpression.EVERY_6_HOURS)
  async holdEverywhere(): Promise<void> {
    if (this.holding) return;
    this.holding = true;
    try {
      const apps = await this.applications.find({
        where: { imageRegistryHost: Not(IsNull()), deletedAt: IsNull() },
        select: { id: true, name: true, imageRegistryHost: true },
        loadEagerRelations: false,
      });
      for (const app of apps) await this.holdImages(app);
      const returnable = this.registry.versionsKept + 1;
      await this.revisions.forgetConfigurations(
        returnable,
        returnable + CONFIGURATIONS_BEYOND,
      );
    } catch (err) {
      this.logger.warn(`[revision] hold pass failed: ${messageOf(err)}`);
    } finally {
      this.holding = false;
    }
  }

  /**
   * Reads the exact image of the releases in use that do not have it: those
   * made before it was recorded, and those that settled before a copy was
   * running. Nothing is restarted and nothing else written.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async readMissing(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      const silent = new Set<string>();
      for (const unread of await this.revisions.findUnreadImages(
        READ_AT_ONCE,
      )) {
        await this.readLate(unread, silent);
      }
    } catch (err) {
      this.logger.warn(`[revision] image pass failed: ${messageOf(err)}`);
    } finally {
      this.reading = false;
    }
  }

  /** A cluster that does not answer costs one wait in a pass, not one for each of its applications. */
  private async readLate(
    unread: UnreadImage,
    silent: Set<string>,
  ): Promise<void> {
    const app = await this.applications.findOne({
      where: { id: unread.applicationId },
    });
    if (app?.currentRevisionId !== unread.revisionId) return;
    if (silent.has(app.clusterId)) return;
    if (!(await this.revisions.claimImageRead(unread.revisionId, unread.reads)))
      return;
    try {
      const cluster = await this.clusters.findOne({
        where: { id: app.clusterId },
      });
      if (!cluster?.kubeconfigEncrypted) return;
      const revision = await this.revisions.findById(unread.revisionId);
      const images = await this.read(
        app,
        revision?.imageRef,
        this.encryption.decrypt(cluster.kubeconfigEncrypted),
      );
      if (!images?.containers.length) return;
      const recorded = await this.revisions.recordImageRead(
        unread.revisionId,
        { imageDigest: images.digest, containerImages: images.containers },
        app,
      );
      if (recorded) await this.holdImages(app);
    } catch (err) {
      silent.add(app.clusterId);
      this.logger.warn(
        `[revision] image of ${app.name} not read yet: ${messageOf(err)}`,
      );
    }
  }

  private async read(
    app: ApplicationEntity,
    imageRef: string | undefined,
    kubeconfig: string,
  ): Promise<RunningImages | null> {
    if (!imageRef) return null;
    let found: RunningImages | null = null;
    for (const selector of podSelectorsOf(app)) {
      found = runningImages(
        await this.kubernetes.listPodsByLabel(
          kubeconfig,
          app.k8sNamespace,
          selector,
        ),
        imageRef,
      );
      if (found.containers.length) break;
    }
    if (found?.reason) {
      this.logger.warn(
        `[revision] exact image of ${app.name} (${imageRef}) not known: ${found.reason}`,
      );
    }
    return found;
  }

  private async originOf(
    app: ApplicationEntity,
    { imageRef, buildId, rolledBackTo, promotedFrom }: Released,
  ): Promise<
    Pick<Recorded, 'buildId' | 'commitSha'> & { promotedFrom?: PromotedFrom }
  > {
    // A build of its own may have the same tag, and is not where this came from.
    if (promotedFrom) {
      return {
        promotedFrom,
        commitSha: promotedFrom.commitSha ?? undefined,
      };
    }
    if (rolledBackTo) {
      const target = await this.revisions.findByApplicationIdAndRevisionNumber(
        app.id,
        rolledBackTo,
      );
      const earlier = target?.changeMetadata?.promotedFrom as
        | PromotedFrom
        | undefined;
      if (earlier) {
        return { promotedFrom: earlier, commitSha: target.commitSha };
      }
      if (target?.buildId || target?.commitSha) {
        return { buildId: target.buildId, commitSha: target.commitSha };
      }
    }
    const build =
      (buildId &&
        (await this.builds.findOne({
          where: { id: buildId, applicationId: app.id },
        }))) ||
      (imageRef && (await this.buildOfImage(app.id, imageRef)));
    return build
      ? { buildId: build.id, commitSha: build.commitSha ?? undefined }
      : {};
  }

  private async buildOfImage(
    applicationId: string,
    imageRef: string,
  ): Promise<AppBuildEntity | null> {
    const status = AppBuildStatus.COMPLETED;
    const imageDigest = digestIn(imageRef);
    return this.builds.findOne({
      where: [
        { applicationId, status, imageRef: withoutDigest(imageRef) },
        ...(imageDigest ? [{ applicationId, status, imageDigest }] : []),
      ],
      order: { createdAt: 'DESC' },
    });
  }

  private async orNothing<T>(
    app: ApplicationEntity,
    what: string,
    work: () => Promise<T>,
  ): Promise<T | null> {
    try {
      return await work();
    } catch (err) {
      this.logger.warn(
        `[revision] ${what} not recorded for ${app.name}: ${messageOf(err)}`,
      );
      return null;
    }
  }
}

/** Components the platform installs carry their own labels, not the application's id. */
export function podSelectorsOf(app: {
  id: string;
  slug?: string | null;
}): string[] {
  return [
    `flui-app-id=${app.id}`,
    ...(app.slug
      ? [`app.kubernetes.io/instance=${app.slug}`, `app=${app.slug}`]
      : []),
  ];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
