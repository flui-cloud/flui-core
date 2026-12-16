const get = jest.fn();
const localClusters: unknown[] = [];
jest.mock('./repositories/cli-cluster.repository', () => ({
  CliClusterRepository: jest.fn().mockImplementation(() => ({
    find: async () => localClusters,
  })),
}));
jest.mock('./config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'http://api.example.test/api/v1',
    getApiKey: () => 'flui_visitor',
  })),
}));
jest.mock('./api-client', () => {
  const actual = jest.requireActual('./api-client');
  return {
    ...actual,
    ApiClient: jest.fn().mockImplementation(() => ({ get })),
  };
});

import { ApiError } from './api-client';
import { findClusterById, listClusters } from './cluster-listing';
import { resolveClusterRef } from './resolve-cluster';

describe('listClusters', () => {
  beforeEach(() => {
    get.mockReset();
    localClusters.length = 0;
  });

  it('lets a visit that ended through, instead of reporting no clusters', async () => {
    get.mockRejectedValue(
      new ApiError('Your visit has ended. Start a new one', 401, {
        code: 'VISITOR_GONE',
      }),
    );
    await expect(listClusters()).rejects.toThrow('Your visit has ended');
    await expect(resolveClusterRef()).rejects.toThrow(/^Your visit has ended/);
    await expect(resolveClusterRef()).rejects.not.toThrow('flui env create');
  });

  it('still falls back to the local list for any other failure', async () => {
    get.mockRejectedValue(new ApiError('Invalid or revoked API key', 401, {}));
    await expect(listClusters()).resolves.toEqual({
      clusters: [],
      apiError: 'Invalid or revoked API key',
    });
  });

  it("keeps this machine's record of the control and adds the nodes only the API knows", async () => {
    localClusters.push({
      id: 'c1',
      name: 'control-x',
      clusterType: 'control',
      masterIpAddress: '203.0.113.10',
      nodes: [
        {
          nodeType: 'master',
          serverName: 'control-x-master',
          ipAddress: '203.0.113.10',
        },
      ],
    });
    get.mockResolvedValue([
      {
        id: 'c1',
        name: 'control-x',
        clusterType: 'control',
        masterIpAddress: '198.51.100.99',
        nodes: [
          {
            nodeType: 'master',
            serverName: 'control-x-master',
            ipAddress: '198.51.100.99',
          },
          {
            nodeType: 'worker',
            serverName: 'control-x-worker-2',
            ipAddress: '203.0.113.11',
          },
        ],
      },
    ]);
    const { clusters } = await listClusters();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].masterIpAddress).toBe('203.0.113.10');
    expect(clusters[0].nodes?.map((n) => n.serverName)).toEqual([
      'control-x-master',
      'control-x-worker-2',
    ]);
    expect(clusters[0].nodes?.[0].ipAddress).toBe('203.0.113.10');
  });
});

describe('findClusterById', () => {
  beforeEach(() => get.mockReset());

  it('asks for the cluster on its own, so a deleted one is found too', async () => {
    get.mockResolvedValue({ id: 'c0', name: 'control-a', status: 'deleted' });
    await expect(findClusterById('c0')).resolves.toEqual({
      id: 'c0',
      name: 'control-a',
      status: 'deleted',
    });
    expect(get).toHaveBeenCalledWith('/infrastructure/clusters/c0');
  });

  it('answers null for a cluster the API does not know', async () => {
    get.mockRejectedValue(new ApiError('Cluster c0 not found', 404, {}));
    await expect(findClusterById('c0')).resolves.toBeNull();
  });
});
