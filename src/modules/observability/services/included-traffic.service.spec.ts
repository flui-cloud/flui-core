jest.mock('@kubernetes/client-node', () => ({}));

import { IncludedTrafficService } from './included-traffic.service';

const node = {
  clusterId: 'c1',
  serverName: 'n1',
  provider: 'vultr',
  providerResourceId: 's1',
};

const watching = (cloud: Record<string, unknown>) =>
  new IncludedTrafficService(
    { get: () => ({ getProvider: () => cloud }) } as never,
    { find: async () => [node] } as never,
  );

describe('the traffic a server includes', () => {
  afterEach(() => jest.useRealTimers());

  it('is what its provider says, asked once a day', async () => {
    jest.useFakeTimers();
    const includedTrafficBytes = jest.fn().mockResolvedValue(2e12);
    const service = watching({ includedTrafficBytes });
    await service.byServer();
    expect(await service.byServer()).toEqual(new Map([['c1|n1', 2e12]]));
    expect(includedTrafficBytes).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(25 * 60 * 60 * 1000);
    await service.byServer();
    expect(includedTrafficBytes).toHaveBeenCalledTimes(2);
  });

  it('is unknown where the provider does not say', async () => {
    expect(await watching({}).byServer()).toEqual(new Map([['c1|n1', null]]));
  });

  it('stays the last one read while the provider does not answer', async () => {
    jest.useFakeTimers();
    const includedTrafficBytes = jest
      .fn()
      .mockResolvedValueOnce(2e12)
      .mockRejectedValue(new Error('unreachable'));
    const service = watching({ includedTrafficBytes });
    await service.byServer();
    jest.advanceTimersByTime(25 * 60 * 60 * 1000);
    expect((await service.byServer()).get('c1|n1')).toBe(2e12);
  });
});
