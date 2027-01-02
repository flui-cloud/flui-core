jest.mock('@kubernetes/client-node', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { markProviderKeyChanged } from '../../credentials/credentials-version';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { ScalewayDnsService } from '../../providers/implementations/scaleway/scaleway-dns.service';
import { HetznerDnsService } from '../../providers/services/hetzner-dns.service';
import { NoSavedKeyException } from '../../providers/utils/no-saved-key.exception';
import { DnsKeyProfiles } from './dns-key-profiles';
import { DnsKeyService } from './dns-key.service';

const HETZNER = DnsProvider.HETZNER;
const PENDING = 'dnsKeyPending_hetzner';

interface KeyAtProvider {
  zones?: string[];
  /** What the provider answers to a write; reading always works. */
  denies?: 'write' | 'delete';
  /** The HTTP status every call gets, or a call that never answers. */
  fails?: number | 'timeout';
  /** The record is written, but the answer is lost on the way back. */
  losesAnswer?: boolean;
}

interface Rrset {
  name: string;
  type: string;
  records: Array<{ value: string }>;
}

const failure = (status: number | 'timeout') =>
  status === 'timeout'
    ? new Error('timeout of 10000ms exceeded')
    : Object.assign(new Error(`Request failed with status code ${status}`), {
        response: { status },
      });

/** Hetzner behind the real service: zones, and records grouped by name. */
function hetzner(
  keys: Record<string, KeyAtProvider>,
  zones: Record<string, Rrset[]>,
) {
  const written: string[] = [];
  const keyOf = async (self: unknown) => {
    const { credentialProvider } = self as {
      credentialProvider: { getActiveApiToken(): Promise<string> };
    };
    const key = keys[await credentialProvider.getActiveApiToken()];
    if (!key) throw failure(401);
    if (key.fails) throw failure(key.fails);
    return key;
  };
  jest
    .spyOn(HetznerDnsService.prototype as never, 'createZonesApi' as never)
    .mockImplementation(async function (this: unknown) {
      const key = await keyOf(this);
      const seen = (key.zones ?? []).map((id) => ({
        id: Number(id),
        name: `zone-${id}`,
      }));
      return {
        listZones: async () => ({ data: { zones: seen } }),
      };
    } as never);
  jest
    .spyOn(HetznerDnsService.prototype as never, 'createRRSetsApi' as never)
    .mockImplementation(async function (this: unknown) {
      const key = await keyOf(this);
      const find = (zone: string, name: string, type: string) => {
        const found = zones[zone].find(
          (r) => r.name === name && r.type === type,
        );
        if (!found) throw failure(404);
        return found;
      };
      return {
        getZoneRrset: async (zone: string, name: string, type: string) => ({
          data: { rrset: find(zone, name, type) },
        }),
        listZoneRrsets: async (zone: string) => ({
          data: { rrsets: zones[zone] },
        }),
        createZoneRrset: async (zone: string, rrset: Rrset) => {
          if (key.denies === 'write') throw failure(403);
          written.push(rrset.name);
          zones[zone].push(rrset);
          if (key.losesAnswer) throw failure('timeout');
        },
        deleteZoneRrset: async (zone: string, name: string, type: string) => {
          if (key.denies) throw failure(403);
          const gone = find(zone, name, type);
          zones[zone] = zones[zone].filter((r) => r !== gone);
        },
      };
    } as never);
  return written;
}

const zone = (id: string, extra: Record<string, unknown> = {}) => ({
  zoneName: `zone-${id}`,
  providerZoneName: null,
  dnsProvider: HETZNER,
  providerZoneId: id,
  replicas: [],
  ...extra,
});

const ALL = { zones: ['7'] };

function make(
  setup: {
    /** What each key can do at the provider; a key not listed gets a 401. */
    keys?: Record<string, KeyAtProvider>;
    zones?: Array<ReturnType<typeof zone>>;
    account?: string | null;
    dns?: string;
    dnsUnreadable?: boolean;
    clusters?: Record<string, boolean | Error>;
  } = {},
) {
  let rows: Array<{ id: string; purpose: string; key: string }> = [];
  const add = (purpose: string, key: string) => {
    const id = `${purpose}-${key}`;
    rows = [{ id, purpose, key }, ...rows];
    return { id };
  };
  if (setup.account !== null) add('compute', setup.account ?? 'account');
  if (setup.dns) add('dns', setup.dns);
  const used = setup.zones ?? [zone('7')];
  const existing: Rrset = {
    name: 'www',
    type: 'TXT',
    records: [{ value: '"mine"' }],
  };
  const atProvider: Record<string, Rrset[]> = {};
  for (const id of ['7', '8']) atProvider[id] = [existing];
  const written = hetzner(
    setup.keys ?? { account: ALL, 'dns-key': ALL, old: ALL },
    atProvider,
  );

  const access = {
    createApiToken: jest.fn(
      async (dto: { token: string; purpose: CredentialPurpose }) =>
        add(dto.purpose, dto.token),
    ),
    createAccessKeyPair: jest.fn(
      async (dto: { secretKey: string; purpose: CredentialPurpose }) =>
        add(dto.purpose, dto.secretKey),
    ),
    deleteActiveProviderCredentials: jest.fn(
      async (_p: string, purpose: CredentialPurpose, except?: string) => {
        rows = rows.filter((r) => r.purpose !== purpose || r.id === except);
      },
    ),
  };
  const outcomes = setup.clusters ?? { 'c-1': true };
  const clusters = Object.keys(outcomes).map((id) => ({
    id,
    name: `name-${id}`,
    metadata: {} as Record<string, unknown>,
  }));
  const clusterZones = {
    refreshDnsKey: jest.fn(async (id: string) => {
      const outcome = outcomes[id];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }),
  };
  const merge = () => {
    let keys = {};
    const query = {
      update: () => query,
      set: () => query,
      setParameter: (_name: string, value: string) => {
        keys = JSON.parse(value);
        return query;
      },
      where: (_sql: string, { id }: { id: string }) => {
        Object.assign(clusters.find((c) => c.id === id)!.metadata, keys);
        return query;
      },
      execute: async () => undefined,
    };
    return query;
  };
  const service = new DnsKeyService(
    access as never,
    {
      getActiveApiToken: jest.fn(async (_p: string, purpose: string) => {
        const row = rows.find((r) => r.purpose === purpose);
        if (!row) throw new NoSavedKeyException();
        if (purpose === 'dns' && row.key === setup.dns && setup.dnsUnreadable) {
          throw new NotFoundException('API token with ID x not found');
        }
        return row.key;
      }),
    } as never,
    clusterZones as never,
    { find: jest.fn(async () => used) } as never,
    {
      find: jest.fn(async () =>
        clusters.map((cluster) => ({
          clusterId: cluster.id,
          cluster,
          dnsZone: { dnsProvider: HETZNER },
        })),
      ),
    } as never,
    new DnsKeyProfiles({
      get: jest.fn((_k: string, d: unknown) => d),
    } as never),
    { createQueryBuilder: merge } as never,
  );
  Object.assign(service, { retryDeleteAfterMs: 0 });
  return {
    service,
    access,
    clusterZones,
    clusters,
    outcomes,
    atProvider,
    existing,
    written,
    saved: (purpose: string) =>
      rows.filter((r) => r.purpose === purpose).map((r) => r.key),
    connect: () => service.connect(HETZNER, { apiKey: 'dns-key' }),
  };
}

const message = (work: Promise<unknown>) =>
  work.then(
    () => 'accepted',
    (e: Error) => e.message,
  );
const settled = () => new Promise((r) => setTimeout(r, 5));

afterEach(() => jest.restoreAllMocks());

describe('connecting a key made for DNS', () => {
  it('keeps it apart from the account key and renews the copy on each cluster', async () => {
    const h = make({
      clusters: {
        'c-1': true,
        'c-2': false,
        'c-3': new Error('cluster unreachable'),
      },
    });
    const result = await h.connect();
    expect(h.saved('compute')).toEqual(['account']);
    expect(h.saved('dns')).toEqual(['dns-key']);
    expect(result).toMatchObject({ connected: true, source: 'dns' });
    expect(result.clusters).toEqual([
      { id: 'c-1', name: 'name-c-1', state: 'updated' },
      { id: 'c-2', name: 'name-c-2', state: 'not_used' },
      {
        id: 'c-3',
        name: 'name-c-3',
        state: 'failed',
        error: 'cluster unreachable',
      },
    ]);
  });

  it('saves a Scaleway pair for DNS', async () => {
    const h = make({ zones: [] });
    jest.spyOn(ScalewayDnsService.prototype, 'listZones').mockResolvedValue([]);
    await h.service.connect(DnsProvider.SCALEWAY, {
      accessKey: 'SCWDNS',
      secretKey: 'secret',
    });
    expect(h.access.createAccessKeyPair).toHaveBeenCalledWith(
      expect.objectContaining({
        accessKey: 'SCWDNS',
        purpose: CredentialPurpose.DNS,
      }),
    );
  });

  it.each([
    ['does not see a zone in use', { 'dns-key': { zones: ['99'] } }, /zone-7/],
    ['is refused by the provider', {}, /401/],
  ])('refuses a key that %s', async (_what, keys, said) => {
    const h = make({ keys });
    expect(await message(h.connect())).toMatch(said);
    expect(h.saved('dns')).toEqual([]);
    expect(h.clusterZones.refreshDnsKey).not.toHaveBeenCalled();
  });

  it('looks at the zones Flui keeps a second copy of there', async () => {
    const h = make({
      zones: [
        zone('1', {
          dnsProvider: DnsProvider.SCALEWAY,
          replicas: [{ dnsProvider: HETZNER, providerZoneId: '8' }],
        }),
      ],
    });
    expect(await message(h.connect())).toMatch(/zone-1/);
  });

  it('refuses the account key itself', async () => {
    const h = make();
    await expect(
      h.service.connect(HETZNER, { apiKey: 'account' }),
    ).rejects.toThrow(/whole/);
  });

  it('asks for the fields the provider uses', async () => {
    await expect(
      make().service.connect(DnsProvider.SCALEWAY, { apiKey: 'x' }),
    ).rejects.toThrow(/Secret key/);
    await expect(
      make().service.connect(DnsProvider.NONE, { apiKey: 'x' }),
    ).rejects.toThrow(/DNS/);
  });
});

describe('trying out what the key can write', () => {
  const both = [zone('7'), zone('8')];

  it('writes and deletes a record of its own in every zone in use', async () => {
    const h = make({
      zones: both,
      keys: { account: ALL, 'dns-key': { zones: ['7', '8'] } },
    });
    await h.connect();
    expect(h.written).toHaveLength(2);
    expect(new Set(h.written).size).toBe(2);
    for (const name of h.written) expect(name).toMatch(/^_flui-check-\w{8,}$/);
    expect(h.atProvider).toEqual({ 7: [h.existing], 8: [h.existing] });
  });

  it('refuses a key that only reads, and keeps the one in use', async () => {
    const h = make({
      dns: 'old',
      keys: { account: ALL, old: ALL, 'dns-key': { ...ALL, denies: 'write' } },
    });
    const said = await message(h.connect());
    expect(said).toContain('zone-7');
    expect(said).toMatch(/write/);
    expect(h.saved('dns')).toEqual(['old']);
  });

  it('names the zone and the record it could not delete', async () => {
    const h = make({
      keys: { account: ALL, 'dns-key': { ...ALL, denies: 'delete' } },
    });
    const said = await message(h.connect());
    expect(h.written).toHaveLength(1);
    expect(said).toContain(h.written[0]);
    expect(said).toContain('zone-7');
    expect(h.saved('dns')).toEqual([]);
  });

  it('deletes a record whose confirmation was lost', async () => {
    const h = make({
      keys: { account: ALL, 'dns-key': { ...ALL, losesAnswer: true } },
    });
    expect(await message(h.connect())).toBe('accepted');
    expect(h.written).toHaveLength(1);
    expect(h.atProvider['7']).toEqual([h.existing]);
  });

  it('says so when there is no zone to try it on', async () => {
    const h = make({ zones: [] });
    const result = await h.connect();
    expect(h.written).toEqual([]);
    expect(result.note).toMatch(/only.*read/i);
    expect((await make().connect()).note).toBeUndefined();
  });
});

describe('putting one key in place of another', () => {
  it('leaves only the new one', async () => {
    const h = make({ dns: 'old' });
    await h.connect();
    expect(h.saved('dns')).toEqual(['dns-key']);
  });

  it('keeps the one in use when the new one cannot be saved', async () => {
    const h = make({ dns: 'old' });
    h.access.createApiToken.mockRejectedValue(new Error('disk full'));
    expect(await message(h.connect())).toBe('disk full');
    expect(h.saved('dns')).toEqual(['old']);
  });
});

describe('a DNS key that is saved and cannot be read', () => {
  it('is reported, not taken for the account key', async () => {
    const h = make({ dns: 'old', dnsUnreadable: true });
    const status = await h.service.status(HETZNER, true);
    expect(status).toMatchObject({ connected: true, source: 'dns' });
    expect(status.warning).toMatch(/cannot be read/);
  });

  it('can be replaced, and removed when the account key sees every zone', async () => {
    const h = make({ dns: 'old', dnsUnreadable: true });
    expect(await message(h.connect())).toBe('accepted');
    const other = make({ dns: 'old', dnsUnreadable: true });
    expect(await message(other.service.remove(HETZNER))).toBe('accepted');
    expect(other.saved('dns')).toEqual([]);
  });
});

describe('without a key made for DNS', () => {
  it('nothing changes, and the status says what that means', async () => {
    const status = await make().service.status(HETZNER, true);
    expect(status).toMatchObject({ connected: false, source: 'account' });
    expect(status.warning).toContain('flui provider connect hetzner --for dns');
  });

  it('says nothing about a provider that is not connected at all', async () => {
    expect(
      await make({ account: null }).service.status(HETZNER, true),
    ).toMatchObject({ provider: 'hetzner', connected: false, source: null });
  });
});

describe('removing the DNS key', () => {
  it('goes back to the account key on every cluster', async () => {
    const h = make({ dns: 'old' });
    const result = await h.service.remove(HETZNER);
    expect(h.saved('dns')).toEqual([]);
    expect(result.source).toBe('account');
    expect(h.clusterZones.refreshDnsKey).toHaveBeenCalledWith('c-1', HETZNER);
  });

  it.each([
    ['only the DNS key sees the zones', { account: {}, old: ALL }, /zone-7/],
    [
      'the provider does not answer',
      { account: { fails: 'timeout' }, old: { fails: 'timeout' } },
      /timeout/,
    ],
    [
      'the DNS key gets a server error and the account key misses a zone',
      { account: {}, old: { fails: 503 } },
      /503/,
    ],
    [
      'neither sees them, yet the DNS key still works',
      { account: {}, old: {} },
      /zone-7/,
    ],
  ])('is refused when %s', async (_why, keys, said) => {
    const h = make({ dns: 'old', keys: keys as never });
    expect(await message(h.service.remove(HETZNER))).toMatch(said);
    expect(h.saved('dns')).toEqual(['old']);
  });

  it.each([
    ['is revoked', { account: {}, old: { fails: 401 } }],
    ['is not allowed there any more', { account: {}, old: { fails: 403 } }],
    [
      'does not answer, but the account key sees every zone',
      { account: ALL, old: { fails: 'timeout' } },
    ],
  ])('is allowed when the key %s', async (_why, keys) => {
    const h = make({ dns: 'old', keys: keys as never });
    expect(await message(h.service.remove(HETZNER))).toBe('accepted');
    expect(h.saved('dns')).toEqual([]);
  });
});

describe('a cluster that could not be given the new key', () => {
  const unreachable = () => ({
    'c-1': true,
    'c-2': new Error('cluster unreachable'),
  });

  it('is remembered, and shown until it has it', async () => {
    const h = make({ clusters: unreachable() });
    await h.connect();
    const status = await h.service.status(HETZNER, true);
    expect(status.staleClusters).toBe(1);
    expect(status.clusters).toEqual([
      {
        id: 'c-2',
        name: 'name-c-2',
        state: 'failed',
        error: 'cluster unreachable',
      },
    ]);
    expect(status.warning).toMatch(/Do not revoke/);

    h.outcomes['c-2'] = true;
    h.clusterZones.refreshDnsKey.mockClear();
    await h.service.retryStaleCopies();
    expect(h.clusterZones.refreshDnsKey.mock.calls).toEqual([['c-2', HETZNER]]);
    const after = await h.service.status(HETZNER, true);
    expect(after.staleClusters).toBe(0);
    expect(after.warning).toBeUndefined();
  });

  it('is remembered from before the attempt, in case it is cut short', async () => {
    const h = make();
    h.clusterZones.refreshDnsKey.mockImplementation(async () => {
      expect(h.clusters[0].metadata[PENDING]).toBeTruthy();
      return true;
    });
    await h.connect();
    expect(h.clusters[0].metadata[PENDING]).toBeNull();
  });

  it('is named only to somebody who sees the whole installation', async () => {
    const h = make({ clusters: unreachable() });
    await h.connect();
    const status = await h.service.status(HETZNER, false);
    expect(status.staleClusters).toBe(1);
    expect(status.clusters).toBeUndefined();
    expect(JSON.stringify(status)).not.toMatch(/c-2|unreachable/);
  });
});

describe('when the account key of a provider changes', () => {
  it('renews the copy on the clusters that use it for DNS', async () => {
    const h = make({ clusters: { 'c-1': new Error('cluster unreachable') } });
    h.service.onModuleInit();
    markProviderKeyChanged(CloudProvider.HETZNER);
    await settled();
    expect(h.clusterZones.refreshDnsKey).toHaveBeenCalledWith('c-1', HETZNER);
    expect(h.clusters[0].metadata[PENDING]).toBeTruthy();
    h.service.onModuleDestroy();
    markProviderKeyChanged(CloudProvider.HETZNER);
    await settled();
    expect(h.clusterZones.refreshDnsKey).toHaveBeenCalledTimes(1);
  });

  it('leaves them alone when DNS has a key of its own, or none is served there', async () => {
    const h = make({ dns: 'old' });
    h.service.onModuleInit();
    markProviderKeyChanged(CloudProvider.HETZNER);
    markProviderKeyChanged(CloudProvider.OVH);
    await settled();
    expect(h.clusterZones.refreshDnsKey).not.toHaveBeenCalled();
    h.service.onModuleDestroy();
  });
});
