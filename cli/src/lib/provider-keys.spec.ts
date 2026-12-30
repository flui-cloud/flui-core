import {
  KEY_USES,
  ProviderKeys,
  dnsLines,
  keyFields,
  storageLines,
} from './provider-keys';

function api(reply: unknown = {}) {
  return {
    get: jest.fn().mockResolvedValue(reply),
    post: jest.fn().mockResolvedValue(reply),
    delete: jest.fn().mockResolvedValue(reply),
  };
}

const values = { accessKey: 'SCW', secretKey: 's3cr3t' };

describe('a key made for one use', () => {
  it.each([
    [
      'scaleway',
      'storage',
      '/management/providers/scaleway/object-storage/connect',
    ],
    [
      'hetzner',
      'storage',
      '/management/providers/hetzner/object-storage/connect',
    ],
    ['scaleway', 'dns', '/management/providers/scaleway/dns-key'],
    ['hetzner', 'dns', '/management/providers/hetzner/dns-key'],
  ] as const)(
    'of %s for %s goes to its own route',
    async (provider, use, path) => {
      const client = api();
      await new ProviderKeys(client as never).connect(provider, use, values);
      expect(client.post).toHaveBeenCalledWith(path, values, expect.anything());
    },
  );

  it('asks for the fields the provider uses for it', () => {
    expect(keyFields('hetzner', 'dns').map((f) => f.key)).toEqual(['apiKey']);
    expect(keyFields('hetzner', 'storage').map((f) => f.key)).toEqual([
      'accessKey',
      'secretKey',
    ]);
    expect(keyFields('scaleway', 'dns').map((f) => f.key)).toEqual([
      'accessKey',
      'secretKey',
    ]);
  });

  it('says which providers have one', () => {
    for (const use of KEY_USES) {
      expect(() => keyFields('contabo', use)).toThrow(/hetzner, scaleway/);
    }
  });

  it('never makes the access key id a secret, nor the secret key anything else', () => {
    expect(keyFields('scaleway', 'storage').map((f) => f.secret)).toEqual([
      false,
      true,
    ]);
  });
});

describe('what is shown of a key', () => {
  it.each(['scaleway', 'hetzner'])(
    'gives the key in use to the destinations of %s',
    async (provider) => {
      const client = api();
      await new ProviderKeys(client as never).updateDestinations(provider);
      expect(client.post.mock.calls[0][0]).toBe(
        `/management/providers/${provider}/object-storage/update-destinations`,
      );
    },
  );

  const status = {
    connected: true,
    source: 'storage' as const,
    counts: { storage: 2, account: 1, previous: 0, own: 0, databases: 1 },
  };

  it('names the databases that still keep an older key', () => {
    const text = storageLines({
      ...status,
      destinations: [],
      databases: [{ policyId: 'p', name: 'shop-db', enabled: false }],
    }).join('\n');
    expect(text).toContain('shop-db');
    expect(text).toContain('paused');
  });

  it('gives numbers to somebody who is not shown the names', () => {
    const text = storageLines(status).join('\n');
    expect(text).toContain('2 destination(s): storage key');
    expect(text).toContain('1 destination(s): account key');
    expect(text).toContain('1 database(s)');
    expect(text).not.toContain('0 destination');
  });

  it('says that Flui tries an unreached cluster again by itself', () => {
    const text = dnsLines({
      connected: true,
      source: 'dns',
      note: 'only read',
      clusters: [
        { id: 'c', name: 'eu-1', state: 'failed', error: 'no answer' },
      ],
    }).join('\n');
    expect(text).toMatch(/eu-1.*no answer.*Flui tries again/);
    expect(text).toContain('only read');
  });
});
