jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterDnsCleanupService } from './cluster-dns-cleanup.service';

const OURS = { 'managed-by': 'flui-cloud', 'flui-cluster-id': 'c-1' };

function make({ release = {}, cluster = { id: 'c-1' } as object | null } = {}) {
  const records = [
    { recordId: 'ours', name: 'app', type: 'A', value: '1', labels: OURS },
    { recordId: 'theirs', name: 'www', type: 'A', value: '2' },
  ];
  const deleted: string[] = [];
  const service = new ClusterDnsCleanupService(
    { find: async () => [{ zoneName: 'shop.test' }] } as never,
    {
      forZone: () => ({
        listRecords: async () => records,
        deleteRecord: async (_zone: string, id: string) => deleted.push(id),
      }),
    } as never,
    { findOne: async () => cluster } as never,
    {
      release: async () => ({
        withdrawn: [],
        failed: [],
        kept: [],
        ...release,
      }),
    } as never,
  );
  return { service, deleted };
}

describe('the records a deleted cluster leaves', () => {
  it('removes the ones its endpoints wrote where records keep no labels', async () => {
    const { service } = make({
      release: { withdrawn: [{ fqdn: 'app.shop.test' }] },
    });
    expect(await service.deleteRecordsByClusterId('c-1')).toBe(2);
  });

  it('asks again when a provider could not say what it holds', async () => {
    const refusal = { fqdn: 'shop.test', type: null, error: 'slow down' };
    const { service } = make();
    service.retryAfterMs = 0;
    const release = jest
      .fn()
      .mockResolvedValueOnce({ withdrawn: [], failed: [refusal], kept: [] })
      .mockResolvedValueOnce({
        withdrawn: [{ fqdn: 'app.shop.test' }],
        failed: [],
        kept: [],
      });
    Object.assign(service, { release: { release } });
    expect(await service.deleteRecordsByClusterId('c-1')).toBe(2);
    expect(release).toHaveBeenCalledTimes(2);
    release.mockReset().mockResolvedValue({
      withdrawn: [],
      failed: [refusal],
      kept: [],
    });
    expect(await service.deleteRecordsByClusterId('c-1')).toBe(1);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('touches nothing it did not write', async () => {
    const { service, deleted } = make();
    await service.deleteRecordsByClusterId('c-1');
    expect(deleted).toEqual(['ours']);
  });

  it('still sweeps the labels when the cluster is no longer known', async () => {
    const { service } = make({ cluster: null });
    expect(await service.deleteRecordsByClusterId('c-1')).toBe(1);
  });
});
