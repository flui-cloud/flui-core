import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { repositoryOf } from '../../../common/utils/image-repository';
import { digestIn, tagOf } from '../../applications/utils/image-digest.util';
import {
  forkImagesOf,
  previewImagesOf,
} from '../../flui-registry/registry-image';
import { FluiRegistryClientService } from '../../flui-registry/services/flui-registry-client.service';
import {
  GhcrPackagesService,
  GhcrPackageVersion,
} from '../../repositories/services/ghcr-packages.service';
import { describeError } from '../../shared/utils/error.util';
import { PreviewBuildStatus } from '../core/preview-build.core';
import { isPreviewPackageOf } from '../core/preview-workflow.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';

/** What the registry answers about an image: `unknown` is no answer. */
export type ImageLook =
  | { state: 'there'; digest: string }
  | { state: 'gone' }
  | { state: 'unknown'; reason: string };

export interface ImageOwner {
  applicationId: string;
  /** The account packages are read with. */
  userId: string;
}

/** On GitHub, how many of the previews last used stay, as long as the application has previews. */
export const PREVIEWS_KEPT = 10;
/** Long enough for whoever was handed one to run it. */
const KEPT_MS = 24 * 60 * 60_000;
const ON_GITHUB = 'ghcr.io/';

/** The images of previews, wherever they are kept. */
@Injectable()
export class PreviewImagesService {
  private readonly logger = new Logger(PreviewImagesService.name);

  constructor(
    @InjectRepository(PreviewBuildEntity)
    private readonly builds: Repository<PreviewBuildEntity>,
    @InjectRepository(PreviewWorkflowEntity)
    private readonly workflows: Repository<PreviewWorkflowEntity>,
    private readonly registry: FluiRegistryClientService,
    private readonly packages: GhcrPackagesService,
  ) {}

  async look(
    owner: ImageOwner,
    imageRef: string,
    kind: 'preview' | 'fork' | 'release',
  ): Promise<ImageLook> {
    const reference = digestIn(imageRef) ?? tagOf(imageRef);
    try {
      let digest: string | null;
      if (imageRef.startsWith(ON_GITHUB)) {
        digest =
          (await this.versionsOf(owner.userId, imageRef)).find(
            (v) => v.digest === reference || v.tags.includes(reference),
          )?.digest ?? null;
      } else {
        const { applicationId: id } = owner;
        const images = {
          preview: previewImagesOf(id),
          fork: forkImagesOf(id),
          release: id,
        };
        digest = await this.registry.digestOfTag(images[kind], reference);
      }
      return digest ? { state: 'there', digest } : { state: 'gone' };
    } catch (error) {
      if (error instanceof NotFoundException) return { state: 'gone' };
      return { state: 'unknown', reason: describeError(error) };
    }
  }

  /**
   * Lets go of what GitHub keeps for ever: previews of the application that
   * nobody was handed lately and nothing runs or could go back to. Only
   * versions Flui has on record as previews, and only out of the package of the
   * previews of this application. The registry of Flui cleans up by itself.
   */
  async cleanUp(applicationId: string, userId: string): Promise<number> {
    let removed = 0;
    const before = new Date(Date.now() - KEPT_MS);
    try {
      const kept = (await this.workflows.exists({ where: { applicationId } }))
        ? PREVIEWS_KEPT
        : 0;
      for (const build of await this.unused(applicationId, before, kept)) {
        if (await this.letGo(build, before, userId)) removed++;
      }
    } catch (error) {
      this.logger.warn(
        `Old previews of application ${applicationId} stay on GitHub: ${describeError(error)}`,
      );
    }
    return removed;
  }

  private unused(
    applicationId: string,
    before: Date,
    kept: number,
  ): Promise<PreviewBuildEntity[]> {
    return this.builds
      .createQueryBuilder('b')
      .where('b.applicationId = :applicationId', { applicationId })
      .andWhere('b.status = :ready', { ready: PreviewBuildStatus.READY })
      .andWhere(`b.imageRef LIKE '${ON_GITHUB}%'`)
      .andWhere('b.imageDigest IS NOT NULL')
      .andWhere('b.usedAt < :before', { before })
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM applications a WHERE a."deletedAt" IS NULL AND a."imageRef" LIKE '%' || b."imageDigest")`,
      )
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM app_revisions r JOIN applications a ON a.id = r."applicationId" WHERE a."deletedAt" IS NULL AND r."imageDigest" = b."imageDigest")`,
      )
      .orderBy('b.usedAt', 'DESC')
      .offset(kept)
      .limit(20)
      .getMany();
  }

  private async letGo(
    build: PreviewBuildEntity,
    before: Date,
    userId: string,
  ): Promise<boolean> {
    const [, owner, ...name] = repositoryOf(build.imageRef).split('/');
    const packageName = name.join('/');
    if (!isPreviewPackageOf(packageName, build.applicationId)) return false;
    const versions = await this.versionsOf(userId, build.imageRef).catch(
      noneThere,
    );
    const version = versions.find((v) => v.digest === build.imageDigest);
    if (version?.tags.some((tag) => tag !== build.commitSha)) return false;
    // Taken back first: whoever is handed it at the same moment wins, or asks for a new one.
    const { affected } = await this.builds.update(
      {
        id: build.id,
        status: PreviewBuildStatus.READY,
        usedAt: LessThan(before),
      },
      { status: PreviewBuildStatus.EXPIRED },
    );
    if (!affected || !version) return false;
    try {
      await this.packages.deleteVersion(
        userId,
        owner,
        packageName,
        version.versionId,
      );
    } catch (error) {
      // Still there, so still to be cleaned up, unless its commit was built again meanwhile.
      await this.builds
        .update({ id: build.id }, { status: PreviewBuildStatus.READY })
        .catch(() => undefined);
      throw error;
    }
    return true;
  }

  private versionsOf(
    userId: string,
    imageRef: string,
  ): Promise<GhcrPackageVersion[]> {
    const [, owner, ...name] = repositoryOf(imageRef).split('/');
    return this.packages.listVersions(userId, owner, name.join('/'));
  }
}

function noneThere(error: unknown): GhcrPackageVersion[] {
  if (error instanceof NotFoundException) return [];
  throw error;
}
