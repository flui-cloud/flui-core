import {
  CliDomainInstallService,
  DomainRefusal,
} from './cli-domain-install.service';
import {
  domainHosts,
  domainScriptEnv,
  systemHostsOf,
} from '../lib/domain-install';

type Zones = Record<string, Record<string, Record<string, string[]>>>;

function service(zonesByProvider: Zones, ip = '203.0.113.7') {
  const writes: Array<{ provider: string; name: string; values: string[] }> =
    [];
  const deletes: string[] = [];
  const factory = {
    getDnsProviderOrFail: (provider: string) => ({
      getZoneByName: async (name: string) =>
        zonesByProvider[provider]?.[name]
          ? { zoneId: `${provider}:${name}`, name }
          : null,
      listRecords: async (zoneId: string) => {
        const [, zone] = zoneId.split(':');
        return Object.entries(zonesByProvider[provider][zone]).map(
          ([name, [value]]) => ({
            recordId: `${name}/A`,
            zoneId,
            type: 'A',
            name,
            value: value ?? ip,
            ttl: 300,
          }),
        );
      },
      setRecordValues: async (c: { name: string; values: string[] }) => {
        writes.push({ provider, name: c.name, values: c.values });
        return [];
      },
      deleteRecord: async (_: string, id: string) => {
        deletes.push(id);
      },
    }),
  };
  return {
    writes,
    deletes,
    domains: new CliDomainInstallService(factory as never),
  };
}

const zone = (names: string[] = []): Record<string, string[]> =>
  Object.fromEntries(names.map((n) => [n, []]));

describe('installing on a domain', () => {
  it('finds the longest zone holding the domain at any connected provider', async () => {
    const { domains } = service({
      hetzner: { 'example.com': zone() },
      scaleway: { 'stage.example.com': zone() },
    });
    const install = await domains.prepare({
      domain: 'flui.stage.example.com',
      names: {},
      dnsProviders: ['hetzner', 'scaleway'],
    });
    expect(install).toMatchObject({
      dnsProvider: 'scaleway',
      providerZone: 'stage.example.com',
      hosts: {
        web: 'dashboard.flui.stage.example.com',
        api: 'api.flui.stage.example.com',
        auth: 'auth.flui.stage.example.com',
      },
    });
  });

  it('refuses a name already in the zone and offers free subdomains', async () => {
    const { domains } = service({
      hetzner: { 'example.com': zone(['api', 'flui', '*.c.flui-2']) },
    });
    const refusal = await domains
      .prepare({
        domain: 'example.com',
        names: {},
        dnsProviders: ['hetzner'],
        envName: 'prod',
      })
      .catch((e) => e);
    expect(refusal).toBeInstanceOf(DomainRefusal);
    expect(refusal.message).toContain('api.example.com');
    expect(refusal.proposals.slice(0, 2)).toEqual([
      'prod.example.com',
      'flui-3.example.com',
    ]);
  });

  it('refuses a subdomain that already holds another installation', async () => {
    const { domains } = service({
      hetzner: { 'example.com': zone(['*.cluster.stage', 'www']) },
    });
    await expect(
      domains.prepare({
        domain: 'stage.example.com',
        names: {},
        dnsProviders: ['hetzner'],
      }),
    ).rejects.toThrow('already has records under it');
  });

  it('says where to connect a provider when none can hold the domain', async () => {
    const { domains } = service({ hetzner: {} });
    await expect(
      domains.prepare({ domain: 'example.org', names: {}, dnsProviders: [] }),
    ).rejects.toThrow('flui config set hetzner');
    await expect(
      domains.prepare({
        domain: 'example.org',
        names: {},
        dnsProviders: ['hetzner'],
      }),
    ).rejects.toThrow('No zone holding example.org');
  });

  it('writes the three names relative to the provider zone', async () => {
    const { domains, writes } = service({});
    await domains
      .writeRecords(
        {
          domain: 'stage.example.com',
          dnsProvider: 'hetzner',
          providerZone: 'example.com',
          hosts: domainHosts('stage.example.com', { dashboard: 'console' }),
        },
        '203.0.113.7',
      )
      .catch(() => undefined);
    expect(writes).toEqual([]);
    const ok = service({ hetzner: { 'example.com': zone() } });
    await ok.domains.writeRecords(
      {
        domain: 'stage.example.com',
        dnsProvider: 'hetzner',
        providerZone: 'example.com',
        hosts: domainHosts('stage.example.com', { dashboard: 'console' }),
      },
      '203.0.113.7',
    );
    expect(ok.writes.map((w) => w.name)).toEqual([
      'console.stage',
      'api.stage',
      'auth.stage',
    ]);
  });

  it('removes only the names that still point at the installation', async () => {
    const { domains, deletes } = service({
      hetzner: {
        'example.com': {
          'dashboard.stage': ['203.0.113.7'],
          'api.stage': ['198.51.100.1'],
          'auth.stage': ['203.0.113.7'],
          www: ['203.0.113.7'],
        },
      },
    });
    await domains.removeRecords(
      {
        domain: 'stage.example.com',
        dnsProvider: 'hetzner',
        providerZone: 'example.com',
        hosts: domainHosts('stage.example.com'),
      },
      '203.0.113.7',
    );
    expect(deletes).toEqual(['dashboard.stage/A', 'auth.stage/A']);
  });
});

describe('the addresses of an installation', () => {
  it('keeps nip.io for an installation without a domain', () => {
    expect(
      systemHostsOf({ masterIpAddress: '203.0.113.7', nipHostnameToken: 'k1' }),
    ).toEqual({
      base: 'k1.203-0-113-7.nip.io',
      api: 'api.k1.203-0-113-7.nip.io',
      web: 'app.k1.203-0-113-7.nip.io',
      auth: 'auth.k1.203-0-113-7.nip.io',
    });
  });

  it('uses the domain it was installed on', () => {
    const hosts = domainHosts('example.com');
    expect(
      systemHostsOf({
        masterIpAddress: '203.0.113.7',
        metadata: {
          domainInstall: {
            domain: 'example.com',
            dnsProvider: 'hetzner',
            providerZone: 'example.com',
            hosts,
          },
        },
      }).web,
    ).toBe('dashboard.example.com');
  });

  it('refuses names that are not one label, or the same twice', () => {
    expect(() => domainHosts('example.com', { api: 'a.b' })).toThrow(
      '--api-name',
    );
    expect(() => domainHosts('example.com', { api: 'auth' })).toThrow(
      'different',
    );
  });

  it('gives the installer the names and turns the platform certificate on', () => {
    expect(
      domainScriptEnv({
        domain: 'stage.example.com',
        dnsProvider: 'hetzner',
        providerZone: 'example.com',
        hosts: domainHosts('stage.example.com'),
      }),
    ).toEqual({
      FLUI_BASE_DOMAIN: 'stage.example.com',
      FLUI_API_HOST: 'api.stage.example.com',
      FLUI_WEB_HOST: 'dashboard.stage.example.com',
      FLUI_WEB_APEX_HOST: 'dashboard.stage.example.com',
      FLUI_AUTH_HOST: 'auth.stage.example.com',
      FLUI_SYSTEM_TLS_ENABLED: 'true',
    });
    expect(domainScriptEnv(null)).toEqual({});
  });
});
