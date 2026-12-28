import {
  Injectable,
  Logger,
  Inject,
  forwardRef,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ImageRepository } from '../repositories/image.repository';
import { ImageEntity } from '../entities/image.entity';
import { GhcrTagDto, LostRevisionDto } from '../dto/ghcr.dto';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import {
  GhcrPackagesService,
  GhcrPackageVersion,
} from '../../repositories/services/ghcr-packages.service';
import { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { FluiRegistryClientService } from '../../flui-registry/services/flui-registry-client.service';
import { fluiImageName } from '../../flui-registry/registry-image';
import { AppRevisionsRepository } from '../../applications/repositories/app-revisions.repository';
import {
  PLATFORM_CHILD_WINDOW_MS,
  pinnedTo,
  withoutDigest,
} from '../../applications/utils/image-digest.util';

@Injectable()
export class ImageRegistryService {
  private readonly logger = new Logger(ImageRegistryService.name);

  constructor(
    private readonly imageRepository: ImageRepository,
    @Inject(forwardRef(() => ApplicationsRepository))
    private readonly applicationsRepository: ApplicationsRepository,
    @Inject(forwardRef(() => RepositoriesRepository))
    private readonly repositoriesRepository: RepositoriesRepository,
    @Inject(forwardRef(() => GhcrPackagesService))
    private readonly ghcrPackagesService: GhcrPackagesService,
    @Inject(forwardRef(() => ApplicationDeployService))
    private readonly applicationDeployService: ApplicationDeployService,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    private readonly registryClient: FluiRegistryClientService,
    @Inject(forwardRef(() => AppRevisionsRepository))
    private readonly appRevisionsRepository: AppRevisionsRepository,
  ) {}

  private async assertSafeToDeleteVersion(
    app: ApplicationEntity,
    appId: string,
    target: { tags: string[]; digest?: string },
  ): Promise<string | null> {
    const matchesCurrent = this.versionMatchesImageRef(target, app.imageRef);
    if (matchesCurrent) {
      return 'Cannot delete the image version currently deployed. Deploy a different image first.';
    }

    const latestRelease = await this.operationRepository.findOne({
      where: {
        resourceId: appId,
        operationType: In([
          OperationType.DEPLOY_APPLICATION,
          OperationType.ROLLBACK_APPLICATION,
        ]),
        status: OperationStatus.COMPLETED,
      },
      order: { createdAt: 'DESC' },
    });
    const latestImageRef = (
      latestRelease?.metadata as { imageRef?: string } | undefined
    )?.imageRef;
    if (latestImageRef && this.versionMatchesImageRef(target, latestImageRef)) {
      return 'Cannot delete the image of the latest release. Force the deletion to remove it anyway.';
    }

    return null;
  }

  /** What the application needs of this version: itself, or the image it is a part of. */
  private async needFor(
    app: ApplicationEntity,
    target: GhcrPackageVersion,
    versions: GhcrPackageVersion[],
  ): Promise<{ runs: boolean; rollbacks: boolean; lost: LostRevisionDto[] }> {
    // An untagged version pushed with another is a part of it: without it the
    // image is still listed and can no longer be pulled.
    const wholes = versions.filter(
      (version) =>
        version === target ||
        (target.tags.length === 0 &&
          !!version.createdAt &&
          !!target.createdAt &&
          Math.abs(
            Date.parse(version.createdAt) - Date.parse(target.createdAt),
          ) <= PLATFORM_CHILD_WINDOW_MS),
    );
    const isIn = (image: {
      imageRef?: string | null;
      imageDigest?: string | null;
    }) =>
      wholes.some((version) =>
        image.imageDigest
          ? version.digest === image.imageDigest
          : this.versionMatchesImageRef(version, image.imageRef),
      );
    const [running, kept, revisions] = await Promise.all([
      app.currentRevisionId
        ? this.appRevisionsRepository.findById(app.currentRevisionId)
        : null,
      this.appRevisionsRepository.findImagesToKeep(
        app.id,
        this.registryClient.versionsKept,
      ),
      this.appRevisionsRepository.findImagesOfRevisions(app.id),
    ]);
    return {
      runs:
        this.versionMatchesImageRef(target, app.imageRef) ||
        isIn({ imageRef: app.imageRef }) ||
        (!!running && isIn(running)),
      rollbacks: kept.some(isIn),
      lost: revisions
        .filter(isIn)
        .map(({ revisionNumber, imageRef, createdAt }) => ({
          revisionNumber,
          imageRef,
          releasedAt: createdAt,
        })),
    };
  }

  /**
   * A GitHub package is shared by every application built from the same code,
   * and one may run an image another built. In the instance's own registry each
   * has its own copy.
   */
  private async assertNotNeededElsewhere(
    app: ApplicationEntity,
    target: GhcrPackageVersion,
    store: { name: string; versions: GhcrPackageVersion[] },
    force = false,
  ): Promise<void> {
    if (app.imageRegistryHost) return;
    const others = await this.applicationsRepository.findOthersWithImage(
      app.id,
      store.name,
    );
    for (const other of others) {
      const need = await this.needFor(other, target, store.versions);
      if (need.runs) {
        throw new BadRequestException(
          'Cannot delete this image version: another application runs it.',
        );
      }
      if (need.rollbacks && !force) {
        throw new BadRequestException(
          'Another application would need this image version to go back to one of its latest releases. Force the deletion to remove it anyway: those releases can then no longer be restored.',
        );
      }
    }
  }

  private versionMatchesImageRef(
    target: { tags: string[]; digest?: string },
    imageRef: string | null | undefined,
  ): boolean {
    if (!imageRef) return false;
    const at = imageRef.indexOf('@');
    const digest =
      at >= 0 && /^sha256:[0-9a-f]{64}$/.test(imageRef.slice(at + 1))
        ? imageRef.slice(at + 1)
        : null;
    if (digest && target.digest === digest) return true;
    if (digest) return false;
    const head = at >= 0 ? imageRef.slice(0, at) : imageRef;
    const lastColon = head.lastIndexOf(':');
    const lastSlash = head.lastIndexOf('/');
    const tag = lastColon > lastSlash ? head.slice(lastColon + 1) : null;
    if (!tag) return false;
    return target.tags.includes(tag);
  }

  async listImages(filters?: {
    appId?: string;
    tag?: string;
    page?: number;
    limit?: number;
  }): Promise<ImageEntity[]> {
    return this.imageRepository.findAll(filters);
  }

  async listImagesByApp(appId: string): Promise<ImageEntity[]> {
    return this.imageRepository.findByAppId(appId);
  }

  async getImage(imageId: string): Promise<ImageEntity> {
    const image = await this.imageRepository.findById(imageId);
    if (!image) throw new NotFoundException('Image not found');
    return image;
  }

  /**
   * Record a new image after a successful build/webhook. Idempotent — upserts
   * by imageRef. `released: false` keeps it as an available version without
   * calling it the one that runs.
   */
  async recordImage(data: {
    appId: string;
    imageRef: string;
    commitSha: string;
    branch: string;
    released?: boolean;
    imageDigest?: string | null;
  }): Promise<ImageEntity> {
    const hint = {
      commitSha: data.commitSha,
      branch: data.branch,
      imageDigest: data.imageDigest,
    };
    return data.released === false
      ? this.findOrCreateImage(data.appId, data.imageRef, hint)
      : this.setActiveImage(data.appId, data.imageRef, hint);
  }

  /**
   * Single source of truth for "this is the image currently deployed for the
   * app". Finds or creates the local row for `imageRef`, clears every other
   * row's flag, and sets this one's flag to true. Idempotent.
   */
  async setActiveImage(
    appId: string,
    imageRef: string,
    hint?: { commitSha?: string; branch?: string; imageDigest?: string | null },
  ): Promise<ImageEntity> {
    const image = await this.findOrCreateImage(appId, imageRef, hint);
    await this.imageRepository.clearCurrentlyDeployed(appId);
    await this.imageRepository.update(image.id, { isCurrentlyDeployed: true });
    image.isCurrentlyDeployed = true;
    return image;
  }

  private async findOrCreateImage(
    appId: string,
    imageRef: string,
    hint?: { commitSha?: string; branch?: string; imageDigest?: string | null },
  ): Promise<ImageEntity> {
    const known = await this.imageRepository.findByImageRef(imageRef);
    const imageDigest = hint?.imageDigest;
    if (known) {
      if (imageDigest && known.imageDigest !== imageDigest) {
        await this.imageRepository.update(known.id, { imageDigest });
        known.imageDigest = imageDigest;
      }
      return known;
    }
    const image = await this.imageRepository.save({
      appId,
      imageRef,
      commitSha: hint?.commitSha ?? '',
      branch: hint?.branch ?? '',
      ...(imageDigest ? { imageDigest } : {}),
      fluiTags: [],
      isCurrentlyDeployed: false,
    });
    this.logger.log(`Recorded image ${imageRef} for app ${appId}`);
    return image;
  }

  async addFluiTag(imageId: string, tag: string): Promise<ImageEntity> {
    const image = await this.getImage(imageId);
    if (image.fluiTags.includes(tag)) {
      return image;
    }
    image.fluiTags = [...image.fluiTags, tag];
    await this.imageRepository.update(imageId, { fluiTags: image.fluiTags });
    return image;
  }

  async removeFluiTag(imageId: string, tag: string): Promise<ImageEntity> {
    const image = await this.getImage(imageId);
    image.fluiTags = image.fluiTags.filter((t) => t !== tag);
    await this.imageRepository.update(imageId, { fluiTags: image.fluiTags });
    return image;
  }

  async markAsDeployed(imageId: string): Promise<void> {
    const image = await this.getImage(imageId);
    await this.imageRepository.clearCurrentlyDeployed(image.appId);
    await this.imageRepository.update(imageId, { isCurrentlyDeployed: true });
  }

  async deleteImage(imageId: string): Promise<void> {
    const image = await this.getImage(imageId);
    if (image.isCurrentlyDeployed) {
      throw new BadRequestException(
        'Cannot delete an image that is currently deployed. Deploy a different image first.',
      );
    }
    await this.imageRepository.delete(imageId);
    this.logger.log(`Deleted image record ${imageId} (${image.imageRef})`);
  }

  // ── GHCR Registry Management ──────────────────────────────────────────

  async listGhcrTagsForApp(
    appId: string,
    userId: string,
  ): Promise<GhcrTagDto[]> {
    const app = await this.ownedApplication(appId, userId);
    const store = await this.imageStoreFor(app);
    const ghcrTags = store.versions.map((v) => ({
      ...v,
      imageRef:
        v.tags.length > 0
          ? `${store.name}:${v.tags[0]}`
          : `${store.name}@${v.digest}`,
      isCurrentlyDeployed: false,
      hasLocalRecord: false,
      fluiTags: [],
    }));
    const localImages = await this.imageRepository.findByAppId(appId);

    const localByShortSha = new Map<string, ImageEntity>();
    const localByDigest = new Map<string, ImageEntity>();
    for (const img of localImages) {
      const sha = img.commitSha.slice(0, 7);
      localByShortSha.set(sha, img);
      const digest = this.extractDigest(img.imageRef) ?? img.imageDigest;
      if (digest) localByDigest.set(digest, img);
    }

    return ghcrTags.map((t) => {
      const localByTag = t.tags
        .map((tag) => localByShortSha.get(tag))
        .find(Boolean);
      const local =
        localByTag ?? (t.digest ? localByDigest.get(t.digest) : undefined);
      return {
        ...t,
        isCurrentlyDeployed: local?.isCurrentlyDeployed ?? false,
        hasLocalRecord: !!local,
        localImageId: local?.id,
        fluiTags: local?.fluiTags ?? [],
      };
    });
  }

  private extractDigest(imageRef: string | undefined | null): string | null {
    if (!imageRef) return null;
    const at = imageRef.lastIndexOf('@');
    if (at < 0) return null;
    const candidate = imageRef.slice(at + 1);
    return /^sha256:[0-9a-f]{64}$/.test(candidate) ? candidate : null;
  }

  /**
   * List GHCR package versions for an arbitrary owner/repo without requiring
   * an Application entity. Used by RAW_MANIFEST system apps whose images live
   * on GHCR but aren't bound to a Flui repository.
   *
   * Requires the user to have a GitHub App installation on the owner org.
   * For third-party public repos (zitadel/zitadel etc.) use
   * listGhcrTagsViaRegistryApi() instead.
   */
  async listGhcrTagsForRepo(
    owner: string,
    packageName: string,
    userId: string,
  ): Promise<GhcrTagDto[]> {
    const ghcrVersions = await this.ghcrPackagesService.listVersions(
      userId,
      owner,
      packageName,
    );
    return ghcrVersions.map((v) => ({
      versionId: v.versionId,
      digest: v.digest,
      tags: v.tags,
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
      htmlUrl: v.htmlUrl,
      imageRef:
        v.tags.length > 0
          ? `ghcr.io/${owner}/${packageName}:${v.tags[0]}`
          : `ghcr.io/${owner}/${packageName}@${v.digest}`,
      isCurrentlyDeployed: false,
      hasLocalRecord: false,
      fluiTags: [],
    }));
  }

  /**
   * List GHCR tags for a public package via the anonymous Docker Registry v2
   * API. Used for RAW_MANIFEST system apps whose images live on GHCR but
   * are not bound to a Flui-managed GitHub repository.
   *
   * Works for:
   *   - Third-party orgs (zitadel/zitadel, etc.) — no GitHub App needed
   *   - Private GitHub orgs whose GHCR packages are public (flui-cloud/*)
   *
   * Pagination: GHCR returns tags in arbitrary (often ascending) order with
   * no Link header. We iterate via the `?last=` cursor up to `maxPages`. For
   * zitadel-scale repos (~5000 tags) this is ~5 round-trips; the caller's
   * allowedVersions filter then narrows to the relevant subset.
   */
  async listGhcrTagsViaRegistryApi(
    owner: string,
    packageName: string,
    maxPages = 10,
  ): Promise<GhcrTagDto[]> {
    const repoPath = `${owner}/${packageName}`;
    const tokenResp = await fetch(
      `https://ghcr.io/token?scope=repository:${repoPath}:pull`,
    );
    if (!tokenResp.ok) {
      throw new Error(
        `GHCR token request failed for ${repoPath}: HTTP ${tokenResp.status}`,
      );
    }
    const { token } = (await tokenResp.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}` };

    const PAGE_SIZE = 1000;
    const allTags: string[] = [];
    let cursor: string | null = null;

    for (let page = 0; page < maxPages; page++) {
      const url = cursor
        ? `https://ghcr.io/v2/${repoPath}/tags/list?n=${PAGE_SIZE}&last=${encodeURIComponent(cursor)}`
        : `https://ghcr.io/v2/${repoPath}/tags/list?n=${PAGE_SIZE}`;
      const resp = await fetch(url, { headers });
      if (!resp.ok) {
        if (resp.status === 404) return [];
        throw new Error(
          `GHCR tag list failed for ${repoPath}: HTTP ${resp.status}`,
        );
      }
      const body = (await resp.json()) as { tags: string[] | null };
      const pageTags = body.tags ?? [];
      if (pageTags.length === 0) break;
      allTags.push(...pageTags);
      if (pageTags.length < PAGE_SIZE) break;
      cursor = pageTags.at(-1);
    }

    return allTags.map((t) => ({
      versionId: 0,
      digest: '',
      tags: [t],
      createdAt: '',
      updatedAt: '',
      htmlUrl: `https://github.com/${owner}/${packageName}/pkgs/container/${packageName}`,
      imageRef: `ghcr.io/${repoPath}:${t}`,
      isCurrentlyDeployed: false,
      hasLocalRecord: false,
      fluiTags: [],
    }));
  }

  async resolveGhcrTagDigest(
    owner: string,
    packageName: string,
    tag: string,
  ): Promise<string | null> {
    const repoPath = `${owner}/${packageName}`;
    const tokenResp = await fetch(
      `https://ghcr.io/token?scope=repository:${repoPath}:pull`,
    );
    if (!tokenResp.ok) return null;
    const { token } = (await tokenResp.json()) as { token: string };
    const resp = await fetch(
      `https://ghcr.io/v2/${repoPath}/manifests/${encodeURIComponent(tag)}`,
      {
        method: 'HEAD',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: [
            'application/vnd.oci.image.index.v1+json',
            'application/vnd.oci.image.manifest.v1+json',
            'application/vnd.docker.distribution.manifest.list.v2+json',
            'application/vnd.docker.distribution.manifest.v2+json',
          ].join(', '),
        },
      },
    );
    if (!resp.ok) return null;
    return resp.headers.get('docker-content-digest');
  }

  async deleteGhcrTagForApp(
    appId: string,
    versionId: number,
    userId: string,
    options?: { force?: boolean },
  ): Promise<LostRevisionDto[]> {
    const app = await this.ownedApplication(appId, userId);
    const store = await this.imageStoreFor(app);
    const target = store.versions.find((v) => v.versionId === versionId);
    if (!target) {
      throw new NotFoundException('Image version not found');
    }

    const need = await this.needFor(app, target, store.versions);
    if (need.runs) {
      throw new BadRequestException(
        'Cannot delete the image version currently deployed. Deploy a different image first.',
      );
    }
    if (need.rollbacks && !options?.force) {
      throw new BadRequestException(
        'A rollback to one of the latest releases would need this image version. Force the deletion to remove it anyway: those releases can then no longer be restored.',
      );
    }
    await this.assertNotNeededElsewhere(app, target, store, options?.force);
    if (!options?.force) {
      const blockReason = await this.assertSafeToDeleteVersion(
        app,
        appId,
        target,
      );
      if (blockReason) {
        throw new BadRequestException(blockReason);
      }
    }

    await store.remove(target);

    const locals = await this.imageRepository.findByAppId(appId);
    for (const tag of target.tags) {
      const local = locals.find((l) => l.commitSha.startsWith(tag));
      if (local && !local.isCurrentlyDeployed) {
        await this.imageRepository.delete(local.id);
      }
    }
    if (target.digest) {
      const localByDigest = locals.find(
        (l) => this.extractDigest(l.imageRef) === target.digest,
      );
      if (localByDigest && !localByDigest.isCurrentlyDeployed) {
        await this.imageRepository.delete(localByDigest.id);
      }
    }

    this.logger.log(
      `Deleted image version ${versionId} (tags=${target.tags.join(',') || '(untagged)'}, digest=${target.digest ?? 'n/a'}) for app ${appId}${options?.force ? ' [forced]' : ''}`,
    );
    return need.lost;
  }

  /** The content a tag of the application's own image means now; null when the registry does not say. */
  async digestOfTag(
    app: ApplicationEntity,
    imageRef: string,
  ): Promise<string | null> {
    try {
      const { name, versions } = await this.imageStoreFor(app);
      const tagged = withoutDigest(imageRef);
      const found = versions.find((v) =>
        v.tags.some((tag) => tagged === `${name}:${tag}`),
      );
      return found?.digest || null;
    } catch (err) {
      this.logger.warn(
        `Could not read what ${imageRef} means now: ${err.message}`,
      );
      return null;
    }
  }

  /** Access (`app:deploy`) is checked by the route. */
  async redeployGhcrTag(appId: string, tag: string) {
    const app = await this.applicationsRepository.findById(appId);
    if (!app) throw new NotFoundException('Application not found');
    const { versions, name } = await this.imageStoreFor(app);

    const isDigestRef = /^sha256:[0-9a-f]{64}$/.test(tag);
    const isShortDigest = !isDigestRef && /^[0-9a-f]{12,64}$/.test(tag);

    let imageRef: string;
    let digest: string | null = null;
    if (isDigestRef || isShortDigest) {
      const match = versions.find((v) =>
        isDigestRef
          ? v.digest === tag
          : v.digest?.replace(/^sha256:/, '').startsWith(tag),
      );
      if (!match) {
        throw new NotFoundException(
          `No image version matches digest "${tag}" for ${name}`,
        );
      }
      imageRef = `${name}@${match.digest}`;
    } else {
      const tagged = versions.find((v) => v.tags.includes(tag));
      if (!tagged) {
        throw new NotFoundException(`Tag "${tag}" not found for ${name}`);
      }
      imageRef = `${name}:${tag}`;
      digest = tagged.digest;
    }

    const op = await this.applicationDeployService.triggerDeployWithImage(
      app.id,
      pinnedTo(imageRef, digest),
      app.userId,
    );
    await this.setActiveImage(app.id, imageRef, { imageDigest: digest });
    return op;
  }

  async deployImageById(imageId: string, userId: string) {
    const image = await this.getImage(imageId);
    const app = await this.applicationsRepository.findById(image.appId);
    if (!app) throw new NotFoundException('Application not found');

    const digest =
      (await this.digestOfTag(app, image.imageRef)) ?? image.imageDigest;
    const op = await this.applicationDeployService.triggerDeployWithImage(
      app.id,
      pinnedTo(image.imageRef, digest),
      userId,
    );
    await this.setActiveImage(app.id, image.imageRef, { imageDigest: digest });
    return op;
  }

  // ── Private helpers ──────────────────────────────────────────────────

  private async ownedApplication(
    appId: string,
    userId: string,
  ): Promise<ApplicationEntity> {
    const app = await this.applicationsRepository.findById(appId);
    if (!app) throw new NotFoundException('Application not found');
    if (app.userId !== userId)
      throw new ForbiddenException('Not owner of this application');
    return app;
  }

  /**
   * Where an application's images are kept, and how a version of them is
   * removed: the instance's own registry for an application set up there,
   * its owner's GHCR package otherwise.
   */
  private async imageStoreFor(app: ApplicationEntity): Promise<{
    name: string;
    versions: GhcrPackageVersion[];
    remove: (version: GhcrPackageVersion) => Promise<void>;
  }> {
    if (app.imageRegistryHost) {
      const listed = await this.registryClient.listVersions(app.id);
      return {
        name: fluiImageName(app.imageRegistryHost, app.id),
        versions: listed.map((v) => ({
          ...v,
          createdAt: '',
          updatedAt: '',
          htmlUrl: '',
        })),
        remove: (version) =>
          this.registryClient.deleteDigest(app.id, version.digest),
      };
    }
    const { owner, packageName } = await this.ghcrContextFor(app);
    return {
      name: `ghcr.io/${owner}/${packageName}`,
      versions: await this.ghcrPackagesService.listVersions(
        app.userId,
        owner,
        packageName,
      ),
      remove: (version) =>
        this.ghcrPackagesService.deleteVersion(
          app.userId,
          owner,
          packageName,
          version.versionId,
        ),
    };
  }

  private async ghcrContextFor(app: ApplicationEntity) {
    const repositoryId = (app.sourceConfig as GitBuildSourceConfig)
      ?.repositoryId;
    if (!repositoryId) {
      throw new BadRequestException(
        'Application is not linked to a repository',
      );
    }

    const repository = await this.repositoriesRepository.findOwnedById(
      repositoryId,
      app.userId,
    );
    if (!repository) throw new NotFoundException('Linked repository not found');

    // Prefer parsing owner/packageName from the actual deployed imageRef:
    // it's the authoritative source for where the package was published, and
    // survives slug renames or workflow naming-scheme changes (which would
    // otherwise yield a 404 because `flui-${app.slug}` no longer matches).
    // Fall back to the slug-based name only for apps that have never deployed.
    const parsed = this.parseGhcrImageRef(app.imageRef);
    const owner = parsed?.owner ?? repository.owner.toLowerCase();
    const packageName = parsed?.packageName ?? `flui-${app.slug}`;

    return { owner, packageName, app, repository };
  }

  /**
   * Parse "ghcr.io/<owner>/<packageName>:<tag>" → { owner, packageName }.
   * Returns null for non-GHCR refs or malformed strings.
   */
  private parseGhcrImageRef(
    imageRef: string | undefined | null,
  ): { owner: string; packageName: string } | null {
    if (!imageRef) return null;
    const noTag = imageRef.split('@')[0].split(':')[0];
    if (!noTag.startsWith('ghcr.io/')) return null;
    const path = noTag.slice('ghcr.io/'.length);
    const slashIdx = path.indexOf('/');
    if (slashIdx <= 0) return null;
    const owner = path.slice(0, slashIdx).toLowerCase();
    const packageName = path.slice(slashIdx + 1);
    if (!owner || !packageName) return null;
    return { owner, packageName };
  }
}
