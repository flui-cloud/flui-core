import { ZoneScopedDnsProvider } from './zone-scoped-dns-provider';
import {
  DnsRecordType,
  IDnsProvider,
} from '../interfaces/dns-provider.interface';

function provider(records: Array<{ name: string }>) {
  const inner = {
    listRecords: jest.fn(async () =>
      records.map((r, i) => ({
        recordId: `id-${i}`,
        zoneId: 'z',
        type: DnsRecordType.A,
        value: '203.0.113.7',
        ttl: 300,
        ...r,
      })),
    ),
    createRecord: jest.fn(async (c: any) => ({ recordId: 'new', ...c })),
    setRecordValues: jest.fn(async (c: any) => [
      { recordId: 'set', ...c, value: c.values[0] },
    ]),
    deleteRecord: jest.fn(async () => undefined),
  } as unknown as IDnsProvider;
  return {
    inner,
    scoped: new ZoneScopedDnsProvider(
      inner,
      'stage.example.com',
      'example.com',
    ),
  };
}

describe('a Flui zone kept inside a larger zone of the provider', () => {
  it('writes its names under its own label in the provider zone', async () => {
    const { inner, scoped } = provider([]);
    await scoped.createRecord({
      zoneId: 'z',
      type: DnsRecordType.A,
      name: '*.cluster',
      value: '203.0.113.7',
    });
    expect((inner.createRecord as jest.Mock).mock.calls[0][0].name).toBe(
      '*.cluster.stage',
    );
    await scoped.setRecordValues({
      zoneId: 'z',
      type: DnsRecordType.A,
      name: '@',
      values: ['203.0.113.7'],
      ttl: 300,
    });
    expect((inner.setRecordValues as jest.Mock).mock.calls[0][0].name).toBe(
      'stage',
    );
  });

  it('lists only what lives under it, with names relative to it', async () => {
    const { scoped } = provider([
      { name: 'api.stage' },
      { name: 'stage' },
      { name: 'api' },
      { name: 'api.prod' },
      { name: 'backstage' },
    ]);
    expect((await scoped.listRecords('z')).map((r) => r.name)).toEqual([
      'api',
      '@',
    ]);
  });

  it('hands names back relative to itself after a write', async () => {
    const { scoped } = provider([]);
    const created = await scoped.createRecord({
      zoneId: 'z',
      type: DnsRecordType.A,
      name: 'dashboard',
      value: '203.0.113.7',
    });
    expect(created.name).toBe('dashboard');
    expect(created.recordId).toBe('new');
  });

  it('refuses a zone that is not inside the provider zone', () => {
    expect(
      () =>
        new ZoneScopedDnsProvider(
          {} as IDnsProvider,
          'stage.other.com',
          'example.com',
        ),
    ).toThrow('is not a name inside');
  });
});
