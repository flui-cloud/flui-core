import { ClusterType } from '../infrastructure/clusters/entities/cluster.entity';
import { nameIn, namesToTry } from './tried-names.core';
import { TriedNamesService } from './tried-names.service';

jest.mock('@kubernetes/client-node', () => ({}));

describe('the names a cluster must not lose', () => {
  it.each([
    ['https://Api.Example.com:8443/api/v1', 'api.example.com'],
    ['api.hetzner.cloud', 'api.hetzner.cloud'],
    ['http://localhost:3000/api/v1', null],
    ['https://203.0.113.7/api/v1', null],
    ['https://[2001:db8::1]/', null],
    ['https://', null],
    ["x.example'; reboot", null],
    [undefined, null],
  ])('reads the name in %s', (address, name) => {
    expect(nameIn(address)).toBe(name);
  });

  it('always tries the one images come from, and each name once', () => {
    expect(namesToTry(['https://a.example/x', 'a.example'])).toEqual([
      'ghcr.io',
      'a.example',
    ]);
  });

  const service = (
    testConnection: () => Promise<unknown>,
    accounts: unknown[] | Error = [{ provider: 'one' }, { provider: 'one' }],
  ) =>
    new TriedNamesService(
      {
        get: (key: string) =>
          key === 'PUBLIC_API_URL' ? 'https://flui.example.com' : undefined,
      } as never,
      { getProvider: () => ({ testConnection }) } as never,
      {
        find: async () => {
          if (accounts instanceof Error) throw accounts;
          return accounts;
        },
      } as never,
    );

  it("adds the providers' where Flui runs", async () => {
    const asked = jest.fn(async () => ({
      success: true,
      hosts: ['api.one.example'],
    }));
    expect(
      await service(asked).of({ clusterType: ClusterType.CONTROL }),
    ).toEqual(['ghcr.io', 'flui.example.com', 'api.one.example']);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('does not ask them for a cluster that never speaks to them', async () => {
    const asked = jest.fn();
    expect(
      await service(asked).of({ clusterType: ClusterType.WORKLOAD }),
    ).toEqual(['ghcr.io', 'flui.example.com']);
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([
    ['one that cannot be reached', async () => Promise.reject(new Error('no'))],
    ['one that does not say', async () => ({ success: true })],
  ])('goes on without %s', async (_, asked) => {
    expect(
      await service(asked).of({ clusterType: ClusterType.CONTROL }),
    ).toEqual(['ghcr.io', 'flui.example.com']);
  });

  it('goes on when the saved accounts cannot be read', async () => {
    expect(
      await service(jest.fn(), new Error('db')).of({
        clusterType: ClusterType.CONTROL,
      }),
    ).toEqual(['ghcr.io', 'flui.example.com']);
  });
});
