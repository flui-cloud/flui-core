import { ClusterStatus, ClusterType } from '../entities/cluster.entity';
import {
  FluiAccessReconciler,
  readFluiAccessSources,
} from './flui-access.reconciler';

const control = {
  id: 'ctl',
  name: 'control',
  provider: 'hetzner',
  clusterType: ClusterType.CONTROL,
  status: ClusterStatus.READY,
  masterIpAddress: '198.51.100.7',
  masterPrivateIp: '10.0.0.2',
  nodes: [{ ipAddress: '198.51.100.7', privateIp: '10.0.0.2' }],
};

const workload = {
  id: 'wc',
  name: 'edge',
  provider: 'hetzner',
  clusterType: ClusterType.WORKLOAD,
  status: ClusterStatus.READY,
  masterIpAddress: '203.0.113.10',
  nodes: [
    { ipAddress: '203.0.113.10', nodeType: 'master' },
    { ipAddress: '203.0.113.11', nodeType: 'worker' },
  ],
};

describe('keeping Flui out of the nodes’ SSH bans', () => {
  const build = (apply: jest.Mock) => {
    const repo = {
      findOne: jest.fn().mockResolvedValue(control),
      find: jest.fn().mockResolvedValue([workload]),
    };
    const peers = {
      controlPeers: jest
        .fn()
        .mockResolvedValue([{ managementIp: '10.250.0.1' }]),
    };
    const svc = new FluiAccessReconciler(
      repo as never,
      peers as never,
      { apply } as never,
    );
    return { svc, repo, peers };
  };

  it('reads the control by every address, the Flui network included', async () => {
    const { repo, peers } = build(jest.fn());
    await expect(
      readFluiAccessSources(repo as never, peers as never),
    ).resolves.toEqual(['10.0.0.2', '10.250.0.1', '198.51.100.7']);
  });

  it('counts what changed on each node, and names a node it could not reach', async () => {
    const apply = jest
      .fn()
      .mockResolvedValueOnce('FLUI_ACCESS_UPDATED\nFLUI_ACCESS_OK')
      .mockRejectedValueOnce(new Error('SSH exec timeout'));
    const { svc } = build(apply);

    const r = await svc.reconcile(workload as never, ['10.250.0.1']);

    expect(r).toMatchObject({ updated: 1, unchanged: 0, absent: 0 });
    expect(r.failed).toEqual([expect.stringContaining('SSH exec timeout')]);
    expect(apply.mock.calls[0][1]).toContain(
      'fail2ban-client unban 10.250.0.1',
    );
  });

  it('goes over every ready cluster with the same list', async () => {
    const apply = jest.fn().mockResolvedValue('FLUI_ACCESS_OK');
    const { svc, repo } = build(apply);

    await svc.reconcileAll();

    expect(repo.find).toHaveBeenCalledWith({
      where: { status: ClusterStatus.READY },
      relations: ['nodes'],
    });
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('does nothing while no control can be named', async () => {
    const apply = jest.fn();
    const { svc, repo } = build(apply);
    repo.findOne.mockResolvedValue(null);

    await svc.reconcileAll();

    expect(apply).not.toHaveBeenCalled();
  });
});
