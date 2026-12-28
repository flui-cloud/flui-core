import { WorkspaceStorageService } from './workspace-storage.service';

jest.mock('@kubernetes/client-node', () => ({}));

const GB = 1_024 ** 3;
const row = (id: string, over = {}) =>
  ({
    id,
    clusterId: 'c',
    namespace: `ns-${id}`,
    filesGb: 10,
    sizeHeld: null,
    ...over,
  }) as never;

function bench(tenancies: object[]) {
  const update = jest.fn().mockResolvedValue(undefined);
  const reconcile = jest
    .fn()
    .mockResolvedValue({ nodes: [{ supported: true, tenancies }] });
  const service = new WorkspaceStorageService(
    {
      update,
      findBy: () => Promise.resolve([row('a'), row('b')]),
    } as never,
    { reconcile } as never,
  );
  return { service, update, reconcile };
}

describe('The size a Workspace was given', () => {
  it('is held by the disk of its server, files and tools together', async () => {
    const b = bench([
      { namespace: 'ns-a', limitBytes: 20 * GB, usedBytes: 4_096 },
      { namespace: 'ns-b', limitBytes: 20 * GB, usedBytes: 0 },
    ]);
    await b.service.keep();
    expect(b.reconcile).toHaveBeenCalledWith('c', [
      { namespace: 'ns-a', bytes: 20 * GB },
      { namespace: 'ns-b', bytes: 20 * GB },
    ]);
    // Nothing counted in it: its files are on another disk, which holds nobody.
    expect(b.update.mock.calls.map((c) => c[1])).toEqual([
      { sizeHeld: true },
      { sizeHeld: false },
    ]);
  });

  it('is asked once after the first start, and a failure stops nothing', async () => {
    const b = bench([]);
    await b.service.hold(row('a', { sizeHeld: false }));
    expect(b.reconcile).not.toHaveBeenCalled();
    b.reconcile.mockRejectedValue(new Error('away'));
    await expect(b.service.hold(row('a'))).resolves.toBeUndefined();
  });
});
