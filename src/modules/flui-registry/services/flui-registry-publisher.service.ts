import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  FLUI_REGISTRY_CONFIG,
  FluiRegistryConfig,
} from '../flui-registry.config';
import {
  fluiImageName,
  forkImagesOf,
  previewImagesOf,
  registrySecretNames,
} from '../registry-image';
import { FluiRegistryClientService } from './flui-registry-client.service';
import { RegistryCredentialsService } from './registry-credentials.service';
import { RegistrySettingService } from './registry-setting.service';

export interface FluiPushTarget {
  host: string;
  imageName: string;
  secrets: { username: string; password: string };
}

const hostOf = (config: FluiRegistryConfig): string | null =>
  config.mode === 'flui' ? config.host : null;

/** Where an application pushes on the registry at `host`; null on GitHub Container Registry. */
export const fluiPushTargetOn = (
  host: string | null,
  app: { id: string; slug: string },
): FluiPushTarget | null =>
  host
    ? {
        host,
        imageName: fluiImageName(host, app.id),
        secrets: registrySecretNames(app.slug),
      }
    : null;

/**
 * What the build and the cluster need to use the instance's own registry,
 * or nothing when the instance does not run one.
 */
@Injectable()
export class FluiRegistryPublisherService {
  private readonly logger = new Logger(FluiRegistryPublisherService.name);

  constructor(
    @Inject(FLUI_REGISTRY_CONFIG) private readonly config: FluiRegistryConfig,
    private readonly credentials: RegistryCredentialsService,
    private readonly client: FluiRegistryClientService,
    private readonly setting: RegistrySettingService,
  ) {}

  /**
   * The registry host when new builds go to the instance's own registry, as
   * this copy last read it. Setting up a workflow reads `currentPushTarget`.
   */
  host(): string | null {
    return hostOf(this.config);
  }

  pushTarget(app: { id: string; slug: string }): FluiPushTarget | null {
    return fluiPushTargetOn(this.host(), app);
  }

  /** What the images of pull requests from forks may take, all applications together. */
  get forkQuotaBytes(): number {
    return this.config.forkQuotaMb * 1024 * 1024;
  }

  /** The registry host, read from the stored setting at this moment. */
  async currentHost(): Promise<string | null> {
    return hostOf(await this.setting.current());
  }

  async currentPushTarget(app: {
    id: string;
    slug: string;
  }): Promise<FluiPushTarget | null> {
    return fluiPushTargetOn(await this.currentHost(), app);
  }

  issuePushCredential(applicationId: string) {
    return this.credentials.issue(applicationId, 'push');
  }

  issuePreviewCredential(applicationId: string) {
    return this.credentials.issue(applicationId, 'preview');
  }

  revokePreviewCredential(applicationId: string) {
    return this.credentials.revokeForApplication(applicationId, 'preview');
  }

  issuePullCredential(applicationId: string) {
    return this.credentials.issue(applicationId, 'pull');
  }

  /**
   * What an application leaves on the registry when it goes: its credentials
   * at once, its images as far as the registry answers. A registry that cannot
   * be reached does not hold the deletion up — the credentials are already
   * dead, and the images are logged as left behind.
   */
  async forgetApplication(app: {
    id: string;
    imageRegistryHost?: string | null;
  }): Promise<void> {
    await this.credentials.revokeForApplication(app.id);
    if (app.imageRegistryHost) await this.removeImages(app.id, 'Images');
    // Where the releases go says nothing of the previews.
    if (await this.currentHost().catch(() => null)) {
      await this.removeImages(previewImagesOf(app.id), 'Preview images');
      await this.removeImages(forkImagesOf(app.id), 'Images of forks');
    }
  }

  private async removeImages(images: string, what: string): Promise<void> {
    try {
      const removed = await this.client.deleteRepository(images);
      if (removed) this.logger.log(`Removed ${removed} image(s) of ${images}`);
    } catch (error) {
      this.logger.warn(
        `${what} of application ${images} left on the registry: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
