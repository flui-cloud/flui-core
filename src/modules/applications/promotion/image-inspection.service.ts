import { Injectable } from '@nestjs/common';
import { repositoryOf } from '../../../common/utils/image-repository';
import { registryRepositoryFor } from '../../flui-registry/flui-registry.config';
import {
  FluiRegistryClientService,
  MANIFEST_TYPES,
} from '../../flui-registry/services/flui-registry-client.service';
import {
  normaliseArchitecture,
  ServerArchitecture,
} from '../../providers/core/catalogue/server-architecture';
import { ApplicationEntity } from '../entities/application.entity';
import { GhcrSecretRefreshService } from '../services/ghcr-secret-refresh.service';

const CALL_TIMEOUT_MS = 15_000;

export type InspectedImage =
  | { state: 'found'; architectures: ServerArchitecture[] }
  /** The registry says it is not there. */
  | { state: 'gone' }
  /** The registry does not let whoever would download it. */
  | { state: 'denied' }
  /** Kept somewhere Flui does not ask. */
  | { state: 'not-asked'; registry: string }
  | { state: 'no-answer' };

interface Manifest {
  manifests?: Array<{ platform?: { architecture?: string } }>;
  config?: { digest: string };
}

/**
 * Asks a registry about one exact image with the credentials the application
 * that receives it would download it with. Only the two registries whose
 * address does not come from an image reference are asked, besides Flui's own:
 * this runs inside the installation's network.
 */
@Injectable()
export class ImageInspectionService {
  constructor(
    private readonly registry: FluiRegistryClientService,
    private readonly pullSecrets: GhcrSecretRefreshService,
  ) {}

  async onFluiRegistry(
    applicationId: string,
    digest: string,
  ): Promise<InspectedImage> {
    const name = registryRepositoryFor(applicationId);
    return answered(async () =>
      this.read(
        this.registry.url(name),
        digest,
        await this.registry.authorize([{ name, actions: ['pull'] }]),
      ),
    );
  }

  async asPulledBy(
    app: Pick<ApplicationEntity, 'sourceType' | 'userId'>,
    imageRef: string,
    digest: string,
  ): Promise<InspectedImage> {
    const image = repositoryOf(imageRef);
    const [host] = image.split('/');
    if (host === 'ghcr.io') {
      const name = image.slice('ghcr.io/'.length);
      return answered(async () => {
        const token = await this.token(
          `https://ghcr.io/token?service=ghcr.io&scope=repository:${name}:pull`,
          await this.pullSecrets.basicCredentialsFor(app, name.split('/')[0]),
        );
        return token
          ? this.read(`https://ghcr.io/v2/${name}`, digest, bearer(token))
          : { state: 'denied' };
      });
    }
    if (image.includes('/') && /[.:]|^localhost$/.test(host)) {
      return { state: 'not-asked', registry: host };
    }
    const name = image.includes('/') ? image : `library/${image}`;
    return answered(async () => {
      const token = await this.token(
        `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${name}:pull`,
      );
      return token
        ? this.read(
            `https://registry-1.docker.io/v2/${name}`,
            digest,
            bearer(token),
          )
        : { state: 'denied' };
    });
  }

  private async token(url: string, basic?: string): Promise<string | null> {
    const response = await fetch(url, {
      headers: basic ? { Authorization: `Basic ${basic}` } : {},
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if ([401, 403, 404].includes(response.status)) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return ((await response.json()) as { token?: string }).token ?? null;
  }

  private async read(
    repository: string,
    digest: string,
    headers: Record<string, string>,
  ): Promise<InspectedImage> {
    const response = await fetch(`${repository}/manifests/${digest}`, {
      headers: { ...headers, Accept: MANIFEST_TYPES },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (response.status === 404) return { state: 'gone' };
    if ([401, 403].includes(response.status)) return { state: 'denied' };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = (await response.json()) as Manifest;
    const named = manifest.manifests
      ? manifest.manifests.map((m) => m.platform?.architecture)
      : [
          await this.configured(
            `${repository}/blobs/${manifest.config?.digest}`,
            headers,
          ),
        ];
    return {
      state: 'found',
      architectures: [
        ...new Set(named.map(normaliseArchitecture).filter(Boolean)),
      ],
    };
  }

  /** The image is there either way: not knowing what it runs on is said, not refused. */
  private async configured(
    url: string,
    headers: Record<string, string>,
  ): Promise<string | undefined> {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    return ((await response.json()) as { architecture?: string }).architecture;
  }
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function answered(
  ask: () => Promise<InspectedImage>,
): Promise<InspectedImage> {
  try {
    return await ask();
  } catch {
    return { state: 'no-answer' };
  }
}
