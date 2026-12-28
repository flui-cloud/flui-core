jest.mock('@kubernetes/client-node', () => ({}));

import { DnsZoneReconciliationScheduler } from './dns-zone-reconciliation.scheduler';

describe('the periodic look at DNS', () => {
  it('also retries clusters that hold an old key, whatever happened to the zones', async () => {
    const keys = { retryStaleCopies: jest.fn(async () => undefined) };
    const zones = {
      listReconcilableZoneIds: jest.fn(async () => [] as string[]),
    };
    const scheduler = new DnsZoneReconciliationScheduler(
      zones as never,
      keys as never,
    );
    await scheduler.tick();
    expect(keys.retryStaleCopies).toHaveBeenCalledTimes(1);

    zones.listReconcilableZoneIds.mockRejectedValue(new Error('no database'));
    await scheduler.tick().catch(() => undefined);
    expect(keys.retryStaleCopies).toHaveBeenCalledTimes(2);

    keys.retryStaleCopies.mockRejectedValue(new Error('x'));
    zones.listReconcilableZoneIds.mockResolvedValue([]);
    await expect(scheduler.tick()).resolves.toBeUndefined();
  });
});
