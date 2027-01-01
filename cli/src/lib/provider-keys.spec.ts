import { ApiError } from './api-client';
import {
  ProviderKeys,
  dnsKeyFields,
  dnsLines,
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
  it('goes to the route of its use', async () => {
    const client = api();
    const keys = new ProviderKeys(client as never);
    const input = { ...values, region: 'east' };
    await keys.connectStorage('acme', input);
    await keys.connectDns('hetzner', { apiKey: 'token' });
    expect(client.post.mock.calls.map(([path, body]) => [path, body])).toEqual([
      ['/management/providers/acme/object-storage/connect', input],
      ['/management/providers/hetzner/dns-key', { apiKey: 'token' }],
    ]);
  });

  it('asks the installation what a storage key needs', async () => {
    const client = api();
    await new ProviderKeys(client as never).storageForm('acme');
    expect(client.get).toHaveBeenCalledWith(
      '/management/providers/acme/object-storage/form',
    );
  });

  it('asks an installation from before the forms for a plain pair', async () => {
    const client = api();
    const keys = new ProviderKeys(client as never);
    client.get.mockRejectedValue(
      new ApiError('Cannot GET /api/v1/management/…/form', 404),
    );
    const form = await keys.storageForm('hetzner');
    expect(form.fields.map((f) => f.key)).toEqual(['accessKey', 'secretKey']);
    expect(form.regions).toEqual([]);
    await expect(keys.storageForm('acme')).rejects.toThrow('update Flui first');

    client.get.mockRejectedValue(new ApiError('only for: hetzner', 404));
    await expect(keys.storageForm('acme')).rejects.toThrow('only for: hetzner');
  });

  it('asks for the fields of a DNS key, where there is one', () => {
    expect(dnsKeyFields('hetzner').map((f) => f.key)).toEqual(['apiKey']);
    expect(dnsKeyFields('scaleway').map((f) => [f.key, f.secret])).toEqual([
      ['accessKey', false],
      ['secretKey', true],
    ]);
    expect(() => dnsKeyFields('acme')).toThrow(/hetzner, scaleway/);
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
    const text = storageLines({ ...status, region: 'east' }).join('\n');
    expect(text).toContain('its own key (east)');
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
