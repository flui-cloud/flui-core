jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterStatus, ClusterType } from '../entities/cluster.entity';
import { ClusterDeletionService } from './cluster-deletion.service';

async function queued(status: ClusterStatus, removeAnyway: boolean) {
  const add = jest.fn();
  const service = Object.create(
    ClusterDeletionService.prototype,
  ) as ClusterDeletionService;
  Object.assign(service, {
    logger: { log: jest.fn(), debug: jest.fn() },
    clusterRepository: {
      findOne: async () => ({
        id: 'c-1',
        name: 'shop',
        status,
        clusterType: ClusterType.CONTROL,
        nodes: [],
      }),
      save: jest.fn(),
    },
    operationRepository: {
      create: (one: object) => one,
      save: async (one: object) => ({ ...one, id: 'op-1' }),
    },
    infrastructureQueue: { add },
  });
  await service.deleteCluster('c-1', removeAnyway);
  return add.mock.calls[0][1];
}

describe('removing a cluster from Flui anyway', () => {
  it('is refused until an ordinary deletion has failed', async () => {
    await expect(queued(ClusterStatus.READY, true)).rejects.toThrow(
      'Delete it first',
    );
    expect(await queued(ClusterStatus.DELETION_FAILED, true)).toMatchObject({
      force: true,
    });
  });

  it('never happens unless asked for, even after a failure', async () => {
    expect(await queued(ClusterStatus.READY, false)).toMatchObject({
      force: false,
    });
    expect(await queued(ClusterStatus.DELETION_FAILED, false)).toMatchObject({
      force: false,
    });
  });
});
