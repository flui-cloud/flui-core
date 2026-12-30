import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { registryRepositoryFor } from '../flui-registry.config';
import { RegistryImageCopy } from '../registry-image';
import {
  FluiRegistryClientService,
  MANIFEST_TYPES,
  heldTagOf,
} from './flui-registry-client.service';

const CALL_TIMEOUT_MS = 15_000;
const BLOB_TIMEOUT_MS = 15 * 60_000;
/** An index of indexes is as deep as an image gets. */
const DEEPEST = 3;

interface Manifest {
  manifests?: Array<{ digest: string }>;
  config?: { digest: string };
  layers?: Array<{ digest: string }>;
}

interface Moved {
  inside: number;
  sent: number;
  stop?: AbortSignal;
}

/**
 * Gives an application its own copy of an image another one has on the
 * instance's registry, so that it can pull it with its own credential and
 * keeps it when the other is deleted.
 */
@Injectable()
export class RegistryImageCopyService {
  private readonly logger = new Logger(RegistryImageCopyService.name);

  constructor(private readonly client: FluiRegistryClientService) {}

  /**
   * Same content, same digest. Layers are taken over inside the registry when
   * it can, and sent through here when it cannot. Asked again it does only what
   * is missing, so a copy cut short is finished by asking for it once more.
   * `stop` cuts it short: nothing more is written for it.
   */
  async copy(
    { from, to, digest, tag }: RegistryImageCopy,
    stop?: AbortSignal,
  ): Promise<void> {
    if (from === to) return;
    const source = registryRepositoryFor(from);
    const target = registryRepositoryFor(to);
    const name = tag ?? heldTagOf(digest);
    if ((await this.client.digestOfTag(to, name)) === digest) return;
    const moved: Moved = { inside: 0, sent: 0, stop };
    await this.copyManifest(source, target, digest, name, moved, DEEPEST);
    this.logger.log(
      `Copied ${digest} from ${source} to ${target}: ${moved.inside} layer(s) inside the registry, ${moved.sent} sent`,
    );
  }

  private async copyManifest(
    source: string,
    target: string,
    digest: string,
    reference: string,
    moved: Moved,
    depth: number,
  ): Promise<void> {
    if (depth === 0) throw new Error(`Image ${digest} is nested too deeply`);
    const read = await this.call(`${source}/manifests/${digest}`, source, {
      headers: { Accept: MANIFEST_TYPES },
      signal: moved.stop,
    });
    if (read.status === 404) {
      throw new NotFoundException(
        `The image to copy is no longer on the registry: ${digest} of ${source}`,
      );
    }
    await assertOk(read, `Reading ${digest}`);
    const body = await read.text();
    const {
      manifests = [],
      config,
      layers = [],
    } = JSON.parse(body) as Manifest;
    for (const child of manifests) {
      await this.copyManifest(
        source,
        target,
        child.digest,
        child.digest,
        moved,
        depth - 1,
      );
    }
    const blobs = [config, ...layers].flatMap((b) => (b ? [b.digest] : []));
    for (const blob of new Set(blobs)) {
      await this.copyBlob(source, target, blob, moved);
    }
    const put = await this.call(`${target}/manifests/${reference}`, target, {
      method: 'PUT',
      signal: moved.stop,
      headers: { 'Content-Type': read.headers.get('content-type') ?? '' },
      body,
    });
    await assertOk(put, `Writing ${digest}`);
    const written = put.headers.get('docker-content-digest');
    if (written && written !== digest) {
      throw new Error(`The registry wrote ${written} instead of ${digest}`);
    }
  }

  private async copyBlob(
    source: string,
    target: string,
    digest: string,
    moved: Moved,
  ): Promise<void> {
    const there = await this.call(`${target}/blobs/${digest}`, target, {
      method: 'HEAD',
      signal: moved.stop,
    });
    if (there.ok) return;
    const query = new URLSearchParams({ mount: digest, from: source });
    const started = await this.call(
      `${target}/blobs/uploads/?${query}`,
      [target, source],
      { method: 'POST', signal: moved.stop },
    );
    if (started.status === 201) {
      moved.inside++;
      return;
    }
    await assertOk(started, `Starting the upload of ${digest}`);
    const read = await this.call(
      `${source}/blobs/${digest}`,
      source,
      { signal: moved.stop },
      BLOB_TIMEOUT_MS,
    );
    await assertOk(read, `Reading ${digest}`);
    const sent = await this.call(
      locationOf(started),
      target,
      {
        method: 'PATCH',
        signal: moved.stop,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: read.body,
        // Sent as it comes in, so a large layer is never held in memory.
        duplex: 'half',
      } as RequestInit,
      BLOB_TIMEOUT_MS,
    );
    await assertOk(sent, `Sending ${digest}`);
    const end = locationOf(sent);
    const closed = await this.call(
      `${end}${end.includes('?') ? '&' : '?'}digest=${encodeURIComponent(digest)}`,
      target,
      { method: 'PUT', signal: moved.stop },
      BLOB_TIMEOUT_MS,
    );
    await assertOk(closed, `Finishing ${digest}`);
    moved.sent++;
  }

  private async call(
    path: string,
    repositories: string | string[],
    init: RequestInit = {},
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<Response> {
    const [own, ...others] = [repositories].flat();
    const timeout = AbortSignal.timeout(timeoutMs);
    const authorization = await this.client.authorize([
      { name: own, actions: ['pull', 'push'] },
      ...others.map((name) => ({ name, actions: ['pull' as const] })),
    ]);
    return fetch(this.client.url(path), {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        ...authorization,
      },
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  }
}

async function assertOk(response: Response, doing: string): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel();
  throw new Error(`${doing} failed: HTTP ${response.status}`);
}

/**
 * Where to go on with an upload, on the address the registry is reached at
 * from here: it may answer with the public one.
 */
function locationOf(response: Response): string {
  const location = response.headers.get('location');
  if (!location) throw new Error('The registry gave no place to upload to');
  const { pathname, search } = new URL(location, 'https://registry');
  return `${pathname.replace(/^.*?\/v2\//, '')}${search}`;
}
