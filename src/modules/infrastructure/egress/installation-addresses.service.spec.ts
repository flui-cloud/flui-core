const lookup = jest.fn();
jest.mock('node:dns/promises', () => ({
  lookup: (...args: unknown[]) => lookup(...args),
}));

import { In } from 'typeorm';
import { InstallationAddressesService } from './installation-addresses.service';

describe('the addresses of servers recorded by name', () => {
  const clusters = {
    find: async () => [
      {
        masterIpAddress: '203.0.113.1',
        metadata: { byos: { host: 'server.example.org' } },
        nodes: [],
      },
    ],
  };
  const world = () => {
    const rows = new Map<string, string[]>();
    const names = {
      findOne: async ({ where }: { where: { host: string } }) =>
        rows.has(where.host)
          ? { host: where.host, addresses: rows.get(where.host) }
          : null,
      upsert: jest.fn(
        async (row: { host: string; addresses: string[] }) =>
          void rows.set(row.host, row.addresses),
      ),
    };
    const start = () =>
      new InstallationAddressesService(
        clusters as never,
        names as never,
        {} as never,
      );
    return { start, names };
  };
  const answers = (...addresses: string[]) =>
    lookup.mockResolvedValue(addresses.map((address) => ({ address })));

  it('outlive a name server that does not answer, and a restart', async () => {
    const { start, names } = world();
    answers('198.51.100.8', '198.51.100.7');
    const known = {
      addresses: ['198.51.100.7', '198.51.100.8', '203.0.113.1'],
      unknown: [],
    };
    await expect(start().read()).resolves.toEqual(known);
    await start().read();
    expect(names.upsert).toHaveBeenCalledTimes(1);

    lookup.mockRejectedValue(new Error('EAI_AGAIN'));
    await expect(start().read()).resolves.toEqual(known);
  });

  it('follow the name when it moves', async () => {
    const { start } = world();
    answers('198.51.100.7');
    await start().read();
    answers('198.51.100.9');
    const { addresses } = await start().read();
    expect(addresses).toEqual(['198.51.100.9', '203.0.113.1']);
  });

  it('are said to be unknown when there never was an answer', async () => {
    const { start } = world();
    lookup.mockRejectedValue(new Error('ENOTFOUND'));
    await expect(start().read()).resolves.toEqual({
      addresses: ['203.0.113.1'],
      unknown: ['server.example.org'],
    });
  });
});

describe('the private networks of the clusters', () => {
  it('are those built for them and those somebody wrote down', async () => {
    const asked = jest.fn(async () => [
      { ipRange: '10.20.4.0/24' },
      { ipRange: 'fd00::/64' },
    ]);
    const [S1, V2] = [
      '5a000000-0000-4000-8000-000000000001',
      '5a000000-0000-4000-8000-000000000002',
    ];
    const byos = (nodeNetwork: unknown) => ({
      metadata: { byos: { nodeNetwork } },
    });
    const service = new InstallationAddressesService(
      {
        find: async () => [
          { metadata: { vnetConfig: { vnetId: 'v1', subnetId: S1 } } },
          { metadata: { vnetConfig: { vnetId: V2 } } },
          { metadata: { vnetConfig: { vnetId: 'written by hand' } } },
          byos('10.30.0.0/24'),
          byos(['10.31.0.0/24', 7]),
          byos('10.32.0.0/24, 10.33.0.0/24'),
          byos('not a range'),
          byos('0.0.0.0/0'),
          byos({ range: '10.34.0.0/24' }),
          { metadata: null },
        ],
      } as never,
      {} as never,
      { find: asked } as never,
    );
    await expect(service.networks()).resolves.toEqual([
      '10.20.4.0/24',
      '10.30.0.0/24',
      '10.31.0.0/24',
      '10.32.0.0/24',
      '10.33.0.0/24',
    ]);
    expect(asked).toHaveBeenCalledWith({
      where: [{ id: In([S1]) }, { vnetId: In([V2]) }],
      select: { id: true, ipRange: true },
    });
  });
});
