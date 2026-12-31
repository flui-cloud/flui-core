import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { ClusterNodeEntity, NodeType } from '../entities/cluster-node.entity';
import {
  CLOSES_WITHIN_MS,
  UNSEEN_CLOSE_MS,
  answers,
  closingJob,
  closingOrder,
  waitUntilClosed,
} from './server-closing.core';

const node = (serverName: string, nodeType: NodeType) =>
  ({ serverName, nodeType }) as ClusterNodeEntity;

describe('closing a server before its power is cut', () => {
  it('leaves the first server for last, since the others use its disk', () => {
    const nodes = [
      node('main', NodeType.MASTER),
      node('a', NodeType.WORKER),
      node('b', NodeType.WORKER),
    ];
    expect(closingOrder(nodes).map((n) => n.serverName)).toEqual([
      'a',
      'b',
      'main',
    ]);
    expect(nodes[0].serverName).toBe('main');
  });

  it('is closed only after it has been quiet twice in a row', async () => {
    const heard = [true, false, true, false, false];
    const wait = jest.fn(async () => {});
    const isThere = jest.fn(async () => heard.shift()!);
    expect(await waitUntilClosed(true, isThere, wait)).toBe('closed');
    expect(isThere).toHaveBeenCalledTimes(5);
  });

  it('gives up on a server that never closes', async () => {
    let waited = 0;
    const how = await waitUntilClosed(
      true,
      async () => true,
      async (ms) => {
        waited += ms;
      },
    );
    expect(how).toBe('late');
    expect(waited).toBe(CLOSES_WITHIN_MS);
  });

  it('gives a fixed time to a server it could not hear in the first place', async () => {
    const wait = jest.fn(async () => {});
    const isThere = jest.fn();
    expect(await waitUntilClosed(false, isThere, wait)).toBe('unseen');
    expect(wait).toHaveBeenCalledWith(UNSEEN_CLOSE_MS);
    expect(isThere).not.toHaveBeenCalled();
  });

  it('hears both an open door and a closed one', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    expect(await answers('127.0.0.1', port)).toBe(true);
    await new Promise((r) => server.close(r));
    expect(await answers('127.0.0.1', port)).toBe(true);
  });

  it('asks the node by name, and not after its time has passed', () => {
    const job = JSON.parse(
      closingJob('j', 'ns', 'shop-worker-1', new Date(1_800_000_000_000)),
    );
    const { nodeSelector, containers } = job.spec.template.spec;
    expect(nodeSelector).toEqual({ 'kubernetes.io/hostname': 'shop-worker-1' });
    expect(containers[0].args[0]).toContain('-lt 1800000000 ] || exit 0;');
    expect(containers[0].args[0]).toContain('systemctl --no-block poweroff');
    expect(job.spec.backoffLimit).toBe(0);
  });
});
