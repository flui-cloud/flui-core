import {
  FluiRegistryClientService,
  heldNameOf,
  heldTagOf,
  versionIdOf,
} from './flui-registry-client.service';

const APP = '11111111-1111-4111-8111-111111111111';
const D1 = `sha256:${'a'.repeat(64)}`;
const D2 = `sha256:${'b'.repeat(64)}`;

function harness(responses: Record<string, () => Response>) {
  const signed: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const client = new FluiRegistryClientService(
    {
      mode: 'flui',
      host: 'api.example.test',
      internalUrl: 'http://registry.internal:5000',
      realm: null,
      service: 'flui-registry',
      issuer: 'flui-api',
      pushTokenSeconds: 900,
      pullTokenSeconds: 300,
      image: 'zot',
      storage: '1Gi',
      storageBackend: 'filesystem',
      storageClass: null,
      replicas: 1,
      cacheImage: 'redis',
      keepTags: 3,
      appQuotaMb: 0,
      forkQuotaMb: 5120,
      maxRequestMb: 0,
      rateAverage: 0,
      rateBurst: 0,
      ioTimeoutSeconds: 600,
      spaceAlertPercent: 80,
      spaceAlertGib: 50,
    },
    {
      sign: async (claims: Record<string, unknown>) => {
        signed.push(claims);
        return 'signed';
      },
    } as never,
  );
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const key = `${init?.method ?? 'GET'} ${String(url)}`;
        calls.push(key);
        const respond = responses[key];
        return respond ? respond() : new Response(null, { status: 404 });
      },
    );
  return { client, signed, calls };
}

const base = `http://registry.internal:5000/v2/apps/${APP}`;
const digest = (d: string) => () =>
  new Response(null, { status: 200, headers: { 'docker-content-digest': d } });

describe('the API’s calls to the instance registry', () => {
  afterEach(() => jest.restoreAllMocks());

  it('groups tags by the image they point at, with a stable number per image', async () => {
    const { client } = harness({
      [`GET ${base}/tags/list`]: () =>
        Response.json({ tags: ['abc1234', 'latest', 'old1234'] }),
      [`HEAD ${base}/manifests/abc1234`]: digest(D1),
      [`HEAD ${base}/manifests/latest`]: digest(D1),
      [`HEAD ${base}/manifests/old1234`]: digest(D2),
    });

    expect(await client.listVersions(APP)).toEqual([
      { versionId: versionIdOf(D1), digest: D1, tags: ['abc1234', 'latest'] },
      { versionId: versionIdOf(D2), digest: D2, tags: ['old1234'] },
    ]);
    expect(Number.isSafeInteger(versionIdOf(D1))).toBe(true);
  });

  it('signs a token for this one repository and nothing else', async () => {
    const { client, signed } = harness({
      [`DELETE ${base}/manifests/${D1}`]: () =>
        new Response(null, { status: 202 }),
    });
    await client.deleteDigest(APP, D1);

    expect(signed[0].access).toEqual([
      { type: 'repository', name: `apps/${APP}`, actions: ['pull', 'delete'] },
    ]);
    expect(Number(signed[0].exp) - Number(signed[0].iat)).toBe(60);
  });

  it('treats an application with no images yet as having none', async () => {
    const { client } = harness({});
    expect(await client.listVersions(APP)).toEqual([]);
    await expect(client.deleteRepository(APP)).resolves.toBe(0);
  });

  it('removes every image of a deleted application', async () => {
    const { client, calls } = harness({
      [`GET ${base}/tags/list`]: () => Response.json({ tags: ['a', 'b'] }),
      [`HEAD ${base}/manifests/a`]: digest(D1),
      [`HEAD ${base}/manifests/b`]: digest(D2),
      [`DELETE ${base}/manifests/${D1}`]: () =>
        new Response(null, { status: 202 }),
      [`DELETE ${base}/manifests/${D2}`]: () =>
        new Response(null, { status: 202 }),
    });
    await expect(client.deleteRepository(APP)).resolves.toBe(2);
    expect(calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(2);
  });

  describe('clearing what an application left', () => {
    const left = (tags: string[]) => () => Response.json({ tags });

    it('answers with nothing once no tag is there', async () => {
      const removed = new Set<string>();
      const image = (d: string) => () =>
        removed.has(d) ? new Response(null, { status: 404 }) : digest(d)();
      const drop = (d: string) => () => {
        removed.add(d);
        return new Response(null, { status: 202 });
      };
      const { client } = harness({
        [`GET ${base}/tags/list`]: left(['a', 'b']),
        [`HEAD ${base}/manifests/a`]: image(D1),
        [`HEAD ${base}/manifests/b`]: image(D2),
        [`DELETE ${base}/manifests/${D1}`]: drop(D1),
        [`DELETE ${base}/manifests/${D2}`]: drop(D2),
      });
      await expect(client.clearRepository(APP)).resolves.toEqual([]);
      expect([...removed]).toEqual([D1, D2]);
    });

    it('names a tag that stays', async () => {
      const { client } = harness({
        [`GET ${base}/tags/list`]: left(['a']),
        [`HEAD ${base}/manifests/a`]: digest(D1),
        [`DELETE ${base}/manifests/${D1}`]: () =>
          new Response(null, { status: 202 }),
      });
      await expect(client.clearRepository(APP)).resolves.toEqual(['a']);
    });

    it('is fine with an application that never had one', async () => {
      await expect(harness({}).client.clearRepository(APP)).resolves.toEqual(
        [],
      );
    });

    it.each([401, 500, 503])(
      'does not take HTTP %i on a tag for no image',
      async (status) => {
        const { client, calls } = harness({
          [`GET ${base}/tags/list`]: left(['a']),
          [`HEAD ${base}/manifests/a`]: () => new Response(null, { status }),
        });
        await expect(client.clearRepository(APP)).rejects.toThrow(
          `HTTP ${status}`,
        );
        expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
        // The deletion of an application is not held up by it, as before.
        await expect(client.deleteRepository(APP)).resolves.toBe(0);
      },
    );
  });

  it('says so when the registry refuses a deletion', async () => {
    const { client } = harness({
      [`DELETE ${base}/manifests/${D1}`]: () =>
        new Response(null, { status: 401 }),
    });
    await expect(client.deleteDigest(APP, D1)).rejects.toThrow(/HTTP 401/);
  });

  it('measures an application’s images counting each layer once', async () => {
    const IDX = `sha256:${'c'.repeat(64)}`;
    const AMD = `sha256:${'d'.repeat(64)}`;
    const ARM = `sha256:${'e'.repeat(64)}`;
    const blob = (c: string, size: number) => ({
      digest: `sha256:${c.repeat(64)}`,
      size,
    });
    const { client } = harness({
      [`GET ${base}/tags/list`]: () => Response.json({ tags: ['v1', 'v2'] }),
      [`HEAD ${base}/manifests/v1`]: digest(IDX),
      [`HEAD ${base}/manifests/v2`]: digest(D1),
      [`GET ${base}/manifests/${IDX}`]: () =>
        Response.json({ manifests: [{ digest: AMD }, { digest: ARM }] }),
      [`GET ${base}/manifests/${AMD}`]: () =>
        Response.json({
          config: blob('1', 10),
          layers: [blob('2', 100), blob('3', 1000)],
        }),
      [`GET ${base}/manifests/${ARM}`]: () =>
        Response.json({
          config: blob('4', 10),
          layers: [blob('2', 100), blob('5', 1000)],
        }),
      [`GET ${base}/manifests/${D1}`]: () =>
        Response.json({ config: blob('6', 10), layers: [blob('3', 1000)] }),
    });
    await expect(client.repositorySizeBytes(APP)).resolves.toBe(
      10 + 100 + 1000 + 10 + 1000 + 10,
    );
  });

  it('holds the images it is told to by a tag of its own, then lets go of the others', async () => {
    const mine = heldTagOf(D1);
    const old = heldTagOf(D2);
    const { client, calls } = harness({
      [`GET ${base}/tags/list`]: () =>
        Response.json({ tags: ['abc1234', old] }),
      [`GET ${base}/manifests/${D1}`]: () =>
        new Response('{}', {
          headers: {
            'content-type': 'application/vnd.oci.image.index.v1+json',
          },
        }),
      [`PUT ${base}/manifests/${mine}`]: () =>
        new Response(null, { status: 201 }),
      [`DELETE ${base}/manifests/${old}`]: () =>
        new Response(null, { status: 202 }),
    });
    await client.hold(APP, [D1]);
    expect(calls.slice(-2)).toEqual([
      `PUT ${base}/manifests/${mine}`,
      `DELETE ${base}/manifests/${old}`,
    ]);
  });

  it('is not kept from letting go by a tag that is gone', async () => {
    const old = heldTagOf(D2);
    const { client, calls } = harness({
      [`GET ${base}/tags/list`]: () => Response.json({ tags: [old] }),
      [`DELETE ${base}/manifests/${old}`]: () =>
        new Response(null, { status: 202 }),
    });
    await client.hold(APP, ['gone123']);
    expect(calls).toContain(`DELETE ${base}/manifests/${old}`);
  });

  it('remembers what a tag means for as long as it is needed, whatever happens to the tag', async () => {
    const kept = heldNameOf('old1234')!;
    const tags = ['old1234'];
    const { client, calls } = harness({
      [`GET ${base}/tags/list`]: () => Response.json({ tags }),
      [`HEAD ${base}/manifests/old1234`]: digest(D1),
      [`GET ${base}/manifests/${D1}`]: () =>
        new Response('{}', {
          headers: {
            'content-type': 'application/vnd.oci.image.index.v1+json',
          },
        }),
      [`PUT ${base}/manifests/${kept}`]: () => {
        tags.push(kept);
        return new Response(null, { status: 201 });
      },
      [`HEAD ${base}/manifests/${kept}`]: digest(D1),
    });
    await client.hold(APP, ['old1234']);
    expect(tags).toContain(kept);
    tags.shift();
    await client.hold(APP, ['old1234']);
    expect(calls.filter((c) => /^(PUT|DELETE)/.test(c))).toHaveLength(1);
    expect(await client.heldDigestOfTag(APP, 'old1234')).toBe(D1);
  });

  it('lets go of nothing while the registry does not answer about one of the images', async () => {
    const { client, calls } = harness({
      [`GET ${base}/tags/list`]: () => Response.json({ tags: [heldTagOf(D2)] }),
      [`HEAD ${base}/manifests/busy123`]: () =>
        new Response(null, { status: 503 }),
      [`GET ${base}/manifests/${D1}`]: () => new Response('{}'),
      [`PUT ${base}/manifests/${heldTagOf(D1)}`]: () =>
        new Response(null, { status: 201 }),
    });
    await expect(client.hold(APP, ['busy123', D1])).rejects.toThrow('503');
    expect(calls).toContain(`PUT ${base}/manifests/${heldTagOf(D1)}`);
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
  });

  it('lists an image only Flui holds without giving its own tag for a name', async () => {
    const { client } = harness({
      [`GET ${base}/tags/list`]: () =>
        Response.json({ tags: ['abc1234', heldTagOf(D1), heldTagOf(D2)] }),
      [`HEAD ${base}/manifests/abc1234`]: digest(D1),
      [`HEAD ${base}/manifests/${heldTagOf(D1)}`]: digest(D1),
      [`HEAD ${base}/manifests/${heldTagOf(D2)}`]: digest(D2),
    });
    expect(await client.listVersions(APP)).toEqual([
      { versionId: versionIdOf(D1), digest: D1, tags: ['abc1234'] },
      { versionId: versionIdOf(D2), digest: D2, tags: [] },
    ]);
  });
});
