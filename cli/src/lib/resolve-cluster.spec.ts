const listClusters = jest.fn();
const findClusterById = jest.fn();
jest.mock('./cluster-listing', () => ({
  listClusters: () => listClusters(),
  findClusterById: (id: string) => findClusterById(id),
}));

import { resolveClusterRef } from './resolve-cluster';

const LIVE = { id: '7d1e3c2a-1111-4c1e-9f3a-2d4b6c8e0a12', name: 'control-b' };
const RETIRED_ID = '0b6f2a5e-8d1c-4c1e-9f3a-2d4b6c8e0a12';

describe('resolveClusterRef', () => {
  beforeEach(() => {
    listClusters.mockResolvedValue({ clusters: [LIVE] });
    findClusterById.mockReset();
  });

  it('resolves a live cluster from the listing without asking again', async () => {
    await expect(resolveClusterRef('control-b')).resolves.toEqual(LIVE);
    expect(findClusterById).not.toHaveBeenCalled();
  });

  it('resolves the id of a retired cluster for a caller that only reads, marked retired', async () => {
    findClusterById.mockResolvedValue({
      id: RETIRED_ID,
      name: 'control-a',
      status: 'deleted',
    });
    await expect(
      resolveClusterRef(RETIRED_ID, { allowRetired: true }),
    ).resolves.toEqual({ id: RETIRED_ID, name: 'control-a', retired: true });
    expect(findClusterById).toHaveBeenCalledWith(RETIRED_ID);
  });

  it('takes a cluster a rebuild marked lost as retired too', async () => {
    findClusterById.mockResolvedValue({
      id: RETIRED_ID,
      name: 'control-a',
      status: 'lost',
    });
    await expect(
      resolveClusterRef(RETIRED_ID, { allowRetired: true }),
    ).resolves.toEqual({ id: RETIRED_ID, name: 'control-a', retired: true });
  });

  it('refuses a retired cluster to any other caller, saying where its applications can be read', async () => {
    findClusterById.mockResolvedValue({
      id: RETIRED_ID,
      name: 'control-a',
      status: 'deleted',
    });
    await expect(resolveClusterRef(RETIRED_ID)).rejects.toThrow(
      `Cluster control-a (${RETIRED_ID}) is retired. Its applications can still be listed with \`flui app list --cluster ${RETIRED_ID}\`.`,
    );
  });

  it('does not look a name up by id, and lists what exists when nothing matches', async () => {
    await expect(
      resolveClusterRef('control-a', { allowRetired: true }),
    ).rejects.toThrow(/Cluster "control-a" not found[\s\S]*control-b/);
    expect(findClusterById).not.toHaveBeenCalled();
  });

  it('reports an id the API does not know as not found', async () => {
    findClusterById.mockResolvedValue(null);
    await expect(
      resolveClusterRef(RETIRED_ID, { allowRetired: true }),
    ).rejects.toThrow(`Cluster "${RETIRED_ID}" not found`);
  });
});
