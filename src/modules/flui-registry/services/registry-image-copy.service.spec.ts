import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, Server, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  FluiRegistryConfig,
  registryRepositoryFor,
} from '../flui-registry.config';
import {
  FluiRegistryClientService,
  heldTagOf,
} from './flui-registry-client.service';
import { RegistryImageCopyService } from './registry-image-copy.service';

const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const COPY = '22222222-2222-4222-8222-222222222222';
const digestOf = (body: Buffer | string) =>
  `sha256:${createHash('sha256').update(body).digest('hex')}`;
const bodyOf = async (request: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

type Access = Array<{ name: string; actions: string[] }>;

/** A registry that keeps to the distribution API, and may or may not take a layer over by itself. */
class Registry {
  readonly blobs = new Map<string, Buffer>();
  readonly manifests = new Map<string, { type: string; body: string }>();
  readonly writes: string[] = [];
  mounts = true;
  failsAfter = Infinity;
  private readonly uploads = new Map<string, Buffer[]>();
  private server: Server;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      void this.answer(request).then(({ status, headers = {}, body }) => {
        response.writeHead(status, headers);
        response.end(request.method === 'HEAD' ? undefined : body);
      });
    });
    await new Promise<void>((ready) =>
      this.server.listen(0, '127.0.0.1', ready),
    );
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<unknown> {
    this.server.closeAllConnections();
    return new Promise((done) => this.server.close(done));
  }

  private async answer(request: IncomingMessage): Promise<{
    status: number;
    headers?: Record<string, string>;
    body?: Buffer | string;
  }> {
    const { pathname, searchParams } = new URL(request.url, 'http://x');
    const { method } = request;
    const [, repository, kind, reference] =
      /^\/v2\/(apps\/[^/]+)\/(manifests|blobs\/uploads|blobs)\/?(.*)$/.exec(
        pathname,
      );
    const access: Access = JSON.parse(
      Buffer.from(request.headers.authorization.slice(7), 'base64').toString(),
    );
    const may = (name: string, action: string) =>
      access.some((a) => a.name === name && a.actions.includes(action));
    const writes = method !== 'GET' && method !== 'HEAD';
    if (!may(repository, writes ? 'push' : 'pull')) return { status: 401 };
    if (writes) {
      if (this.writes.length >= this.failsAfter) return { status: 503 };
      this.writes.push(`${method} ${kind}`);
    }
    const at = `${repository}/${reference}`;
    if (kind === 'manifests' && writes) {
      const body = (await bodyOf(request)).toString();
      const digest = digestOf(body);
      const { config, layers = [], manifests = [] } = JSON.parse(body);
      const missing =
        [config, ...layers].some(
          (b) => b && !this.blobs.has(`${repository}/${b.digest}`),
        ) ||
        manifests.some(
          (m: any) => !this.manifests.has(`${repository}/${m.digest}`),
        );
      if (missing) return { status: 400 };
      const manifest = { type: request.headers['content-type'], body };
      this.manifests.set(at, manifest);
      this.manifests.set(`${repository}/${digest}`, manifest);
      return { status: 201, headers: { 'docker-content-digest': digest } };
    }
    if (kind === 'manifests') {
      const found = this.manifests.get(at);
      return found
        ? {
            status: 200,
            headers: {
              'content-type': found.type,
              'docker-content-digest': digestOf(found.body),
            },
            body: found.body,
          }
        : { status: 404 };
    }
    if (kind === 'blobs') {
      const blob = this.blobs.get(at);
      return blob ? { status: 200, body: blob } : { status: 404 };
    }
    const place = (id: string) => ({
      location: `https://registry.example.test/v2/${repository}/blobs/uploads/${id}?state=1`,
    });
    if (method === 'POST') {
      const [mount, from] = ['mount', 'from'].map((k) => searchParams.get(k));
      const blob = this.blobs.get(`${from}/${mount}`);
      if (this.mounts && blob && may(from, 'pull')) {
        this.blobs.set(`${repository}/${mount}`, blob);
        return { status: 201 };
      }
      const id = randomUUID();
      this.uploads.set(id, []);
      return { status: 202, headers: place(id) };
    }
    this.uploads.get(reference).push(await bodyOf(request));
    if (method === 'PATCH') return { status: 202, headers: place(reference) };
    const sent = Buffer.concat(this.uploads.get(reference));
    if (digestOf(sent) !== searchParams.get('digest')) return { status: 400 };
    this.blobs.set(`${repository}/${digestOf(sent)}`, sent);
    return { status: 201 };
  }
}

describe('an image of one application given to another', () => {
  const registry = () => new Registry();
  let r: Registry;
  let service: RegistryImageCopyService;
  let digest: string;
  const [source, target] = [ORIGINAL, COPY].map(registryRepositoryFor);
  const layer = Buffer.alloc(3 * 1024 * 1024, 'layer');

  beforeEach(async () => {
    r = registry();
    const internalUrl = await r.start();
    service = new RegistryImageCopyService(
      new FluiRegistryClientService(
        { mode: 'flui', internalUrl } as FluiRegistryConfig,
        {
          sign: async ({ access }: { access: Access }) =>
            Buffer.from(JSON.stringify(access)).toString('base64'),
        } as never,
      ),
    );
    const put = (type: string, manifest: object) => {
      const body = JSON.stringify(manifest);
      r.manifests.set(`${source}/${digestOf(body)}`, { type, body });
      return { digest: digestOf(body) };
    };
    const blob = (content: Buffer) => {
      r.blobs.set(`${source}/${digestOf(content)}`, content);
      return { digest: digestOf(content) };
    };
    const image = (platform: string) =>
      put('application/vnd.oci.image.manifest.v1+json', {
        config: blob(Buffer.from(platform)),
        layers: [blob(layer), blob(Buffer.from(`${platform} files`))],
      });
    ({ digest } = put('application/vnd.oci.image.index.v1+json', {
      manifests: [image('amd64'), image('arm64')],
    }));
  });
  afterEach(() => r.stop());

  const copy = (tag: string | null = '4f1c2e9') =>
    service.copy({ from: ORIGINAL, to: COPY, digest, tag });
  const has = (tag: string) => {
    const found = r.manifests.get(`${target}/${tag}`);
    return found && digestOf(found.body) === digest;
  };
  const blobsOf = (repository: string) =>
    [...r.blobs.keys()]
      .filter((k) => k.startsWith(`${repository}/`))
      .map((k) => k.slice(repository.length + 1))
      .sort();

  it.each([
    ['inside the registry', true],
    ['through the API when the registry does not do it', false],
  ])('is whole and has the same digest, %s', async (_, mounts) => {
    r.mounts = mounts;
    await copy();
    expect(has('4f1c2e9')).toBe(true);
    expect(blobsOf(target)).toEqual(blobsOf(source));
    expect(r.writes.includes('PATCH blobs/uploads')).toBe(!mounts);
  });

  it('outlives the original', async () => {
    await copy();
    for (const all of [r.blobs, r.manifests]) {
      for (const key of [...all.keys()]) {
        if (key.startsWith(source)) (all as Map<string, unknown>).delete(key);
      }
    }
    expect(has('4f1c2e9')).toBe(true);
    await expect(copy()).resolves.toBeUndefined();
  });

  it('is finished by asking again, doing only what is missing', async () => {
    r.mounts = false;
    r.failsAfter = 4;
    await expect(copy()).rejects.toThrow('HTTP 503');
    expect(has('4f1c2e9')).toBeFalsy();
    r.failsAfter = Infinity;
    const before = blobsOf(target).length;
    expect(before).toBeGreaterThan(0);
    r.writes.length = 0;
    await copy();
    expect(has('4f1c2e9')).toBe(true);
    expect(r.writes.filter((w) => w.startsWith('POST'))).toHaveLength(
      blobsOf(source).length - before,
    );
    r.writes.length = 0;
    await copy();
    expect(r.writes).toEqual([]);
  });

  it('is left as it is when whoever asked for it is told to stop', async () => {
    r.mounts = false;
    const stop = new AbortController();
    const push = r.writes.push.bind(r.writes);
    r.writes.push = (...writes: string[]) => {
      if (r.writes.length === 3) stop.abort();
      return push(...writes);
    };
    const asked = { from: ORIGINAL, to: COPY, digest, tag: '4f1c2e9' };
    await expect(service.copy(asked, stop.signal)).rejects.toThrow();
    const written = r.writes.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.writes).toHaveLength(written);
    expect(has('4f1c2e9')).toBeFalsy();
    await expect(service.copy(asked, stop.signal)).rejects.toThrow();
    expect(r.writes).toHaveLength(written);
  });

  it('is held under a name of Flui when it has none, or it would be cleaned up', async () => {
    await copy(null);
    expect(has(heldTagOf(digest))).toBe(true);
  });

  it('says so when it is no longer there', async () => {
    r.manifests.clear();
    await expect(copy()).rejects.toThrow('no longer on the registry');
  });
});
