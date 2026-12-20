import { DnsZoneService } from './dns-zone.service';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';

function service(providerZones: Record<string, string>) {
  const saved: any[] = [];
  const repository = {
    findOne: jest.fn(async () => null),
    create: jest.fn((v) => v),
    save: jest.fn(async (v) => {
      saved.push(v);
      return v;
    }),
  };
  const provider = {
    getZoneByName: jest.fn(async (name: string) =>
      providerZones[name] ? { zoneId: providerZones[name], name } : null,
    ),
  };
  const factory = { getDnsProviderOrFail: jest.fn(() => provider) };
  return {
    saved,
    provider,
    zones: new DnsZoneService(repository as any, factory as any),
  };
}

describe('registering a zone the provider keeps inside a larger one', () => {
  it('uses the zone itself when the provider has it', async () => {
    const { zones, saved } = service({ 'stage.example.com': 'z-stage' });
    await zones.createZone({
      zoneName: 'stage.example.com',
      dnsProvider: DnsProvider.HETZNER,
    } as any);
    expect(saved[0]).toMatchObject({
      providerZoneId: 'z-stage',
      providerZoneName: null,
    });
  });

  it('falls back to the closest zone that contains it', async () => {
    const { zones, saved } = service({ 'example.com': 'z-root' });
    await zones.createZone({
      zoneName: 'flui.stage.example.com',
      dnsProvider: DnsProvider.HETZNER,
    } as any);
    expect(saved[0]).toMatchObject({
      providerZoneId: 'z-root',
      zoneName: 'flui.stage.example.com',
      providerZoneName: 'example.com',
    });
  });

  it('never looks up a bare top-level domain', async () => {
    const { zones, provider } = service({});
    await expect(
      zones.createZone({
        zoneName: 'stage.example.com',
        dnsProvider: DnsProvider.HETZNER,
      } as any),
    ).rejects.toThrow('not found');
    expect(provider.getZoneByName.mock.calls.map((c) => c[0])).toEqual([
      'stage.example.com',
      'example.com',
    ]);
  });
});
