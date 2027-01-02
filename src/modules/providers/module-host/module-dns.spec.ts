import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { knownDnsProviders } from '../core/known-dns-providers';
import { DnsProvider } from '../enums/dns-provider.enum';
import { DnsRecordType } from '../interfaces/dns-provider.interface';
import { NoSavedKeyException } from '../utils/no-saved-key.exception';
import { Descriptor } from './contract.generated';
import { ModuleCallError } from './module-error';
import { ModuleDns, moduleDnsOf } from './module-dns';
import { ModuleGateway } from './provider-modules';
import { ModuleOnSimulator, simulators } from './testing/module-on-simulator';

const field = (key: string, over = {}) => ({
  key,
  label: key,
  providerLabel: key,
  hint: '',
  secret: true,
  required: true,
  format: 'text',
  ...over,
});

const descriptor = (over = {}) =>
  ({
    id: 'acme',
    name: 'Acme',
    methods: ['dns.set'],
    connection: { fields: [field('token', { savedAs: 'apiKey' })] },
    dns: { labels: false, connection: { fields: [field('dnsToken')] } },
    ...over,
  }) as unknown as Descriptor;

/** What the module is asked, and with which key. */
function gatewayOn(
  saved: Partial<Record<CredentialPurpose, string>>,
  rules = {},
) {
  const asked: Array<{ method: string; secrets: unknown; params: unknown }> =
    [];
  const read = (wrap: (key: string) => unknown) =>
    jest.fn(async (_provider: string, purpose = CredentialPurpose.COMPUTE) => {
      const key = saved[purpose as CredentialPurpose];
      if (!key) throw new NoSavedKeyException();
      return wrap(key);
    });
  const process = {
    call: async (
      method: string,
      { secrets }: { secrets: unknown },
      params: unknown,
    ) => {
      asked.push({ method, secrets, params });
      return { zones: [], records: [] };
    },
  };
  const gateway = new ModuleGateway(
    descriptor({
      dns: { connection: { fields: [field('dnsToken')] }, ...rules },
    }),
    process as never,
    {} as never,
    {
      credentials: {
        getActiveApiToken: read((key) => key),
        getActiveFields: read((dnsToken) => ({ dnsToken })),
      } as never,
      settings: {},
    } as never,
  );
  return { asked, dns: new ModuleDns(gateway), gateway };
}

describe('the DNS of a module', () => {
  it('is offered only with a way to make a key for it', () => {
    const offered = (dns: unknown, has = true) =>
      moduleDnsOf({
        descriptor: descriptor({ dns }),
        has: () => has,
      } as never);
    const connection = { fields: [field('dnsToken')] };
    expect(offered({ labels: false, connection })?.name).toBe('Acme');
    expect(offered({ labels: false, connection, name: 'Zones' })?.name).toBe(
      'Zones',
    );
    expect(offered({ labels: false })).toBeNull();
    expect(offered({ labels: false, connection }, false)).toBeNull();
  });

  it('uses the key made for it, and the one of the account without it', async () => {
    const both = gatewayOn({ compute: 'whole', dns: 'narrow' });
    await both.dns.listZones();
    expect(both.asked[0].secrets).toEqual({ dnsToken: 'narrow' });

    const one = gatewayOn({ compute: 'whole' });
    await one.dns.listZones();
    expect(one.asked[0].secrets).toEqual({ token: 'whole' });
  });

  it('never falls back to an account that opens no domains', async () => {
    const { dns, asked, gateway } = gatewayOn(
      { compute: 'whole' },
      { keyRequired: true },
    );
    await expect(dns.listZones()).rejects.toThrow(
      /flui provider connect acme --for dns/,
    );
    expect(asked).toEqual([]);
    const source = moduleDnsOf(gateway)!;
    expect(source.keyRequired).toBe(true);
    await expect(source.saved(CredentialPurpose.COMPUTE)).rejects.toThrow(
      NoSavedKeyException,
    );
    const own = gatewayOn({ dns: 'narrow' }, { keyRequired: true });
    await own.dns.listZones();
    expect(own.asked[0].secrets).toEqual({ dnsToken: 'narrow' });
  });

  it('asks for the root of a domain as the modules name it', async () => {
    const { dns, asked } = gatewayOn({ dns: 'narrow' });
    await dns.setRecordValues({
      zoneId: 'example.test',
      name: '',
      type: DnsRecordType.A,
      values: ['203.0.113.1'],
      ttl: 60,
    });
    expect(asked[0]).toMatchObject({
      method: 'dns.set',
      params: { zone: 'example.test', name: '@', values: ['203.0.113.1'] },
    });
  });

  it('keeps apart the key saved for each use', async () => {
    const { gateway } = gatewayOn({ compute: 'whole' });
    expect(await gateway.savedKey(CredentialPurpose.COMPUTE)).toEqual({
      apiKey: 'whole',
    });
    await expect(gateway.savedKey(CredentialPurpose.DNS)).rejects.toThrow(
      NoSavedKeyException,
    );
  });
});

const withSimulators = simulators ? describe : describe.skip;

const wrongKeys = {
  aws: { accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'x'.repeat(40) },
  vultr: { apiKey: 'X'.repeat(36) },
  google: { serviceAccountKey: '{"type":"service_account"}' },
  azure: {
    tenant: '00000000-0000-4000-8000-000000000001',
    client: '00000000-0000-4000-8000-000000000002',
    clientSecret: 'x'.repeat(40),
    subscription: '00000000-0000-4000-8000-000000000003',
  },
  oracle: { configuration: '[DEFAULT]', privateKey: 'not a key' },
  ovh: {
    applicationKey: 'x'.repeat(16),
    applicationSecret: 'x'.repeat(32),
    consumerKey: 'x'.repeat(32),
  },
};

withSimulators.each(Object.keys(wrongKeys) as (keyof typeof wrongKeys)[])(
  'the domains of %s through its module',
  (provider) => {
    const A = DnsRecordType.A;
    let on: ModuleOnSimulator;
    const dns = () => on.found.dns[0].open();

    beforeAll(async () => {
      on = await ModuleOnSimulator.start(provider);
    });

    afterAll(() => on.stop());

    it('can keep a domain of Flui', async () => {
      expect(on.found.dns.map((one) => one.provider)).toEqual([provider]);
      expect(knownDnsProviders()).toContain(provider as DnsProvider);
      expect(await dns().getZoneByName('Example.test.')).toMatchObject({
        zoneId: 'example.test',
        name: 'example.test',
      });
      expect(await dns().getZoneByName('nobody.test')).toBeNull();
    });

    it('writes, changes, finds again and removes a record', async () => {
      const zoneId = 'example.test';
      const made = await dns().createRecord({
        zoneId,
        name: 'app.prod',
        type: A,
        value: '203.0.113.1',
        ttl: 120,
      });
      expect(await dns().getRecord(zoneId, made.recordId)).toMatchObject({
        name: 'app.prod',
        value: '203.0.113.1',
        ttl: 120,
      });
      const moved = await dns().updateRecord({
        zoneId,
        recordId: made.recordId,
        name: 'app.prod',
        type: A,
        value: '203.0.113.2',
        ttl: 120,
      });
      expect(await dns().getRecord(zoneId, made.recordId)).toBeNull();
      const both = await dns().setRecordValues({
        zoneId,
        name: 'app.prod',
        type: A,
        values: ['203.0.113.2', '203.0.113.3'],
        ttl: 60,
      });
      expect(both).toHaveLength(2);
      for (const { recordId } of both) {
        await dns().deleteRecord(zoneId, recordId);
      }
      expect(await dns().getRecord(zoneId, moved.recordId)).toBeNull();
    });

    it('says a key is wrong before it is saved', async () => {
      const wrong = on.found.dns[0].open(wrongKeys[provider]);
      await expect(wrong.listZones()).rejects.toThrow(ModuleCallError);
    });
  },
);

describe('a domain a provider holds twice', () => {
  const held = (...names: string[]) =>
    new ModuleDns({
      descriptor: descriptor({ dns: { name: 'Acme DNS' } }),
      callForDns: async () => ({
        zones: names.map((name) => ({ id: name, name, ttl: 300, records: 1 })),
      }),
    } as never);

  it('is named once, and not chosen between the two', async () => {
    const dns = held('shop.test', 'twice.test', 'twice.test');
    const names = (await dns.listZones()).map(({ name }) => name);
    expect(names.filter((name) => name === 'twice.test')).toHaveLength(1);
    await expect(dns.getZoneByName('twice.test')).rejects.toThrow(
      /holds the domain twice\.test more than once/,
    );
  });
});
