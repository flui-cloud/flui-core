import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  FLUI_REGISTRY_CONFIG,
  FluiRegistryConfig,
  registryRepositoryFor,
} from '../flui-registry.config';
import { HELD_TAG_PREFIX } from '../registry-image';
import { RegistryAction } from '../registry-scope';
import { RegistrySigningKeyService } from './registry-signing-key.service';

export const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const CALL_TIMEOUT_MS = 15_000;
const LONGEST_TAG = 128;

export interface FluiRegistryVersion {
  /** Stable number from the digest, the shape the image routes address versions by. */
  versionId: number;
  digest: string;
  tags: string[];
}

/** A digest's stable numeric handle: its first 12 hex digits, a safe integer. */
export function versionIdOf(digest: string): number {
  return Number.parseInt(digest.replace(/^sha256:/, '').slice(0, 12), 16);
}

export function heldTagOf(digest: string): string {
  return `${HELD_TAG_PREFIX}${digest.replace(/^sha256:/, '').slice(0, 32)}`;
}

/** Under which name an image known only by a tag is held. Null when it would be too long for one. */
export function heldNameOf(tag: string): string | null {
  const name = `${HELD_TAG_PREFIX}tag-${tag}`;
  return name.length <= LONGEST_TAG ? name : null;
}

/**
 * The API's own calls to the instance registry, one application's repository
 * at a time, with a token it signs for exactly that repository.
 */
@Injectable()
export class FluiRegistryClientService {
  private readonly logger = new Logger(FluiRegistryClientService.name);

  constructor(
    @Inject(FLUI_REGISTRY_CONFIG) private readonly config: FluiRegistryConfig,
    private readonly keys: RegistrySigningKeyService,
  ) {}

  /** Earlier versions of each application the registry keeps. */
  get versionsKept(): number {
    return this.config.keepTags;
  }

  /** An image only Flui still holds has no tags: the one that holds it is not anybody's name for it. */
  async listVersions(applicationId: string): Promise<FluiRegistryVersion[]> {
    const repository = registryRepositoryFor(applicationId);
    const headers = await this.headers(repository, ['pull']);
    const byDigest = new Map<string, string[]>();
    for (const tag of await this.tagsOf(repository, headers)) {
      const digest = await this.digestOf(repository, tag, headers);
      if (!digest) continue;
      const named = tag.startsWith(HELD_TAG_PREFIX) ? [] : [tag];
      byDigest.set(digest, [...(byDigest.get(digest) ?? []), ...named]);
    }
    return [...byDigest.entries()].map(([digest, grouped]) => ({
      versionId: versionIdOf(digest),
      digest,
      tags: grouped,
    }));
  }

  /**
   * Keeps exactly these images of the application out of the registry's own
   * cleanup, each named by its digest or a tag. One named by a tag is held for
   * what the tag means the first time, and can be found by it once the tag is
   * gone. New ones are held before old ones are let go; letting go leaves the
   * image where it is, to be cleaned up like any other.
   */
  async hold(applicationId: string, references: string[]): Promise<void> {
    if (this.config.mode !== 'flui') return;
    const repository = registryRepositoryFor(applicationId);
    const headers = await this.headers(repository, ['pull', 'push', 'delete']);
    const held = (await this.tagsOf(repository, headers)).filter((tag) =>
      tag.startsWith(HELD_TAG_PREFIX),
    );
    const wanted = new Set<string>();
    let failure: Error | null = null;
    for (const reference of new Set(references)) {
      const known = reference.startsWith('sha256:') ? reference : null;
      const name = known ? null : heldNameOf(reference);
      if (name && held.includes(name)) {
        wanted.add(name);
        continue;
      }
      try {
        const digest =
          known ?? (await this.contentOf(repository, reference, headers));
        if (!digest) continue;
        const tag = name ?? heldTagOf(digest);
        if (!held.includes(tag) && !wanted.has(tag)) {
          await this.addTag(repository, digest, tag, headers);
        }
        wanted.add(tag);
      } catch (err) {
        failure ??= err as Error;
      }
    }
    // An older hold may be for the very image that could not be read.
    if (failure) throw failure;
    for (const tag of held) {
      if (wanted.has(tag)) continue;
      await fetch(this.manifestUrl(repository, tag), {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    }
  }

  /** The content a tag means now; null when there is no such tag. */
  async digestOfTag(
    applicationId: string,
    tag: string,
  ): Promise<string | null> {
    if (this.config.mode !== 'flui') return null;
    const repository = registryRepositoryFor(applicationId);
    const headers = await this.headers(repository, ['pull']);
    return this.contentOf(repository, tag, headers);
  }

  /** The content a tag meant when it was held, or means now when it never was. */
  async heldDigestOfTag(
    applicationId: string,
    tag: string,
  ): Promise<string | null> {
    const name = heldNameOf(tag);
    return (
      (name && (await this.digestOfTag(applicationId, name))) ||
      this.digestOfTag(applicationId, tag)
    );
  }

  private async addTag(
    repository: string,
    digest: string,
    tag: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const manifest = await fetch(this.manifestUrl(repository, digest), {
      headers: { ...headers, Accept: MANIFEST_TYPES },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (manifest.status === 404) return;
    if (!manifest.ok) {
      throw new Error(`Registry read failed: HTTP ${manifest.status}`);
    }
    const put = await fetch(this.manifestUrl(repository, tag), {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': manifest.headers.get('content-type') ?? '',
      },
      body: await manifest.arrayBuffer(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!put.ok) throw new Error(`Registry hold failed: HTTP ${put.status}`);
  }

  /** Null only when the registry says it is not there: any other answer may change in a minute. */
  private async contentOf(
    repository: string,
    tag: string,
    headers: Record<string, string>,
  ): Promise<string | null> {
    const response = await fetch(this.manifestUrl(repository, tag), {
      method: 'HEAD',
      headers: { ...headers, Accept: MANIFEST_TYPES },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(
        `Registry read of ${tag} failed: HTTP ${response.status}`,
      );
    }
    return response.headers.get('docker-content-digest');
  }

  private manifestUrl(repository: string, reference: string): string {
    return `${this.baseUrl()}/v2/${repository}/manifests/${encodeURIComponent(reference).replace('%3A', ':')}`;
  }

  async deleteDigest(applicationId: string, digest: string): Promise<void> {
    const repository = registryRepositoryFor(applicationId);
    const response = await fetch(
      `${this.baseUrl()}/v2/${repository}/manifests/${digest}`,
      {
        method: 'DELETE',
        headers: await this.headers(repository, ['pull', 'delete']),
      },
    );
    if (!response.ok && response.status !== 404) {
      throw new Error(`Registry delete failed: HTTP ${response.status}`);
    }
  }

  /**
   * Bytes the application's images take, each layer counted once however many
   * tags or platforms share it. Read from the manifests, so it needs nothing
   * of the registry beyond the distribution API.
   */
  async repositorySizeBytes(applicationId: string): Promise<number> {
    let total = 0;
    for (const size of (await this.repositoryBlobs(applicationId)).values()) {
      total += size;
    }
    return total;
  }

  /** The blobs the application's images are made of, by digest, with their size. */
  async repositoryBlobs(applicationId: string): Promise<Map<string, number>> {
    const repository = registryRepositoryFor(applicationId);
    const headers = await this.headers(repository, ['pull']);
    const visited = new Set<string>();
    const blobs = new Map<string, number>();
    const visit = async (reference: string): Promise<void> => {
      const response = await fetch(
        `${this.baseUrl()}/v2/${repository}/manifests/${reference}`,
        { headers: { ...headers, Accept: MANIFEST_TYPES } },
      );
      if (!response.ok) return;
      const manifest = (await response.json()) as {
        manifests?: Array<{ digest: string }>;
        config?: { digest: string; size: number };
        layers?: Array<{ digest: string; size: number }>;
      };
      for (const child of manifest.manifests ?? []) {
        if (!visited.has(child.digest)) {
          visited.add(child.digest);
          await visit(child.digest);
        }
      }
      for (const blob of [manifest.config, ...(manifest.layers ?? [])]) {
        if (blob) blobs.set(blob.digest, blob.size);
      }
    };
    for (const version of await this.listVersions(applicationId)) {
      await visit(version.digest);
    }
    return blobs;
  }

  /** Every image of the application; the registry's collection frees the space. */
  async deleteRepository(applicationId: string): Promise<number> {
    const versions = await this.listVersions(applicationId);
    for (const version of versions) {
      await this.deleteDigest(applicationId, version.digest);
    }
    return versions.length;
  }

  /**
   * Asks every image of an application to go, and answers with the tags still
   * there. Throws when any of them cannot be read: only a 404 says it is not
   * there.
   */
  async clearRepository(applicationId: string): Promise<string[]> {
    const repository = registryRepositoryFor(applicationId);
    const headers = await this.headers(repository, ['pull']);
    const standing = async () => {
      const found = new Map<string, string>();
      for (const tag of await this.tagsOf(repository, headers)) {
        const digest = await this.contentOf(repository, tag, headers);
        if (digest) found.set(tag, digest);
      }
      return found;
    };
    for (const digest of new Set((await standing()).values())) {
      await this.deleteDigest(applicationId, digest);
    }
    return [...(await standing()).keys()];
  }

  private async tagsOf(
    repository: string,
    headers: Record<string, string>,
  ): Promise<string[]> {
    const listed = await fetch(`${this.baseUrl()}/v2/${repository}/tags/list`, {
      headers,
    });
    if (listed.status === 404) return [];
    if (!listed.ok) {
      throw new Error(`Registry tag list failed: HTTP ${listed.status}`);
    }
    const { tags } = (await listed.json()) as { tags?: string[] | null };
    return tags ?? [];
  }

  private async digestOf(
    repository: string,
    tag: string,
    headers: Record<string, string>,
  ): Promise<string | null> {
    const response = await fetch(
      `${this.baseUrl()}/v2/${repository}/manifests/${encodeURIComponent(tag)}`,
      { method: 'HEAD', headers: { ...headers, Accept: MANIFEST_TYPES } },
    );
    if (!response.ok) {
      this.logger.warn(
        `Registry HEAD ${repository}:${tag} → ${response.status}`,
      );
      return null;
    }
    return response.headers.get('docker-content-digest');
  }

  private async headers(
    repository: string,
    actions: Array<RegistryAction | 'delete'>,
  ): Promise<Record<string, string>> {
    return this.authorize([{ name: repository, actions }]);
  }

  /** What a call shows the registry to act on exactly these repositories. */
  async authorize(
    access: Array<{ name: string; actions: Array<RegistryAction | 'delete'> }>,
  ): Promise<Record<string, string>> {
    const now = Math.floor(Date.now() / 1000);
    const token = await this.keys.sign({
      iss: this.config.issuer,
      sub: 'flui-api',
      aud: this.config.service,
      iat: now,
      nbf: now,
      exp: now + 60,
      jti: randomUUID(),
      access: access.map((a) => ({ type: 'repository', ...a })),
    });
    return { Authorization: `Bearer ${token}` };
  }

  /** Where `path` of the distribution API is, from here. */
  url(path: string): string {
    return `${this.baseUrl()}/v2/${path}`;
  }

  private baseUrl(): string {
    if (this.config.internalUrl) return this.config.internalUrl;
    if (!this.config.host) {
      throw new Error('The instance registry has no host configured');
    }
    return `https://${this.config.host}`;
  }
}
