jest.mock('@kubernetes/client-node', () => ({}));

import type { ClusterEntity } from '../entities/cluster.entity';
import { NodeType } from '../entities/cluster-node.entity';
import { HELD_WHILE_STOPPED } from '../utils/apps-stay.core';
import { AppsStayService } from './apps-stay.service';

const node = (name: string, unschedulable = false, held = false) => ({
  metadata: {
    name,
    annotations: held ? { [HELD_WHILE_STOPPED]: 'true' } : {},
  },
  spec: { unschedulable },
});

const row = (serverName: string, nodeType = NodeType.WORKER) => ({
  serverName,
  nodeType,
});

function setup(nodes: object[] | Error) {
  const kubernetes = {
    listNodes: jest.fn(async () => {
      if (nodes instanceof Error) throw nodes;
      return nodes;
    }),
    holdNode: jest.fn(async () => undefined),
  };
  const service = new AppsStayService(
    kubernetes as never,
    { decrypt: (s: string) => s } as never,
  );
  const cluster = {
    name: 'shop',
    kubeconfigEncrypted: 'sealed',
    nodes: [row('main', NodeType.MASTER), row('worker-1'), row('worker-2')],
  } as unknown as ClusterEntity;
  return { kubernetes, service, cluster };
}

describe('the apps of a cluster that is turned off', () => {
  it('do not move to the server that closes last', async () => {
    const t = setup([node('main'), node('worker-1'), node('worker-2')]);
    await t.service.hold(t.cluster);
    expect(t.kubernetes.holdNode.mock.calls).toEqual([
      ['sealed', 'main', HELD_WHILE_STOPPED, true],
    ]);
  });

  it('are left alone where no other server could take them back', async () => {
    const t = setup([node('main')]);
    await t.service.hold(t.cluster);
    expect(t.kubernetes.holdNode).not.toHaveBeenCalled();
  });

  it('find the server open again after the start, unless a person had closed it', async () => {
    const t = setup([node('main', true, true), node('worker-1', true)]);
    await t.service.release(t.cluster);
    expect(t.kubernetes.holdNode.mock.calls).toEqual([
      ['sealed', 'main', HELD_WHILE_STOPPED, false],
    ]);
  });

  it('leave a server a person closed as it was', async () => {
    const t = setup([node('main', true), node('worker-1')]);
    await t.service.hold(t.cluster);
    expect(t.kubernetes.holdNode).not.toHaveBeenCalled();
  });

  it('never keep a cluster from being turned off', async () => {
    const t = setup(new Error('connect ECONNREFUSED'));
    await expect(t.service.hold(t.cluster)).resolves.toBeUndefined();
  });
});
