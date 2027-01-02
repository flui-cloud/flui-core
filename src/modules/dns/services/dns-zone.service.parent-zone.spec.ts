import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { ModuleCallError } from '../../providers/module-host/module-error';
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
    getZone: jest.fn(async (id: string) =>
      Object.values(providerZones).includes(id) ? { zoneId: id } : null,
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

describe('a zone given by its id', () => {
  const given = (providerZoneId: string) => {
    const { zones, saved } = service({ 'example.com': 'z-root' });
    const done = zones.createZone({
      zoneName: 'example.com',
      providerZoneId,
      dnsProvider: DnsProvider.HETZNER,
    } as any);
    return { done, saved };
  };

  it('is registered only when the provider has it', async () => {
    const held = given('z-root');
    await held.done;
    expect(held.saved[0]).toMatchObject({ providerZoneId: 'z-root' });
    const unknown = given('z-gone');
    await expect(unknown.done).rejects.toThrow(/z-gone not found/);
    expect(unknown.saved).toHaveLength(0);
  });
});

describe('a provider that refuses', () => {
  const refusing = (retryable: boolean) => {
    const made = service({});
    made.provider.getZoneByName.mockRejectedValue(
      new ModuleCallError({
        code: 'conflict',
        message: 'Held twice.',
        retryable,
      }),
    );
    return made.zones.createZone({
      zoneName: 'example.com',
      dnsProvider: 'aws',
    } as any);
  };

  it('says which key to connect when the one there opens too little', async () => {
    const made = service({});
    made.provider.getZoneByName.mockRejectedValue(
      new ModuleCallError({
        code: 'permission_denied',
        message: 'Not with this key.',
      }),
    );
    await expect(
      made.zones.createZone({
        zoneName: 'example.com',
        dnsProvider: 'aws',
      } as any),
    ).rejects.toThrow(/Not with this key\. Connect a key for DNS/);
  });

  it('is told in its own words', async () => {
    await expect(refusing(false)).rejects.toThrow(
      new BadRequestException('Held twice.'),
    );
    await expect(refusing(true)).rejects.toThrow(BadGatewayException);
  });
});
