jest.mock('@kubernetes/client-node', () => ({}));

import type { V1Node, V1Pod } from '@kubernetes/client-node';
import type { ClusterEntity } from '../entities/cluster.entity';
import {
  asleepMessage,
  closedWithItsServer,
} from '../utils/cluster-awake.core';
import { ClusterAwakeService } from './cluster-awake.service';

const STARTED = Date.parse('2026-12-31T09:33:30Z');
const BEFORE = '2026-12-31T09:31:20Z';
const AFTER = '2026-12-31T09:34:20Z';

const node = (name: string, heartbeat: string, status = 'True') =>
  ({
    metadata: { name },
    status: {
      conditions: [
        { type: 'Ready', status, lastHeartbeatTime: new Date(heartbeat) },
      ],
    },
  }) as unknown as V1Node;

const pod = (name: string, over: object = {}, owner = 'ReplicaSet') =>
  ({
    metadata: { name, namespace: 'apps', ownerReferences: [{ kind: owner }] },
    status: {
      phase: 'Succeeded',
      conditions: [
        { type: 'DisruptionTarget', reason: 'TerminationByKubelet' },
      ],
      ...over,
    },
  }) as unknown as V1Pod;

function setup(looks: (V1Node[] | Error)[], pods: V1Pod[] = []) {
  const kubernetes = {
    listNodes: jest.fn(async () => {
      const look = looks.length > 1 ? looks.shift()! : looks[0];
      if (look instanceof Error) throw look;
      return look;
    }),
    listPodsEverywhere: jest.fn(async () => pods),
    deletePodAsSeen: jest.fn(async () => true),
  };
  const service = new ClusterAwakeService(
    kubernetes as never,
    { decrypt: (s: string) => s } as never,
  );
  let now = STARTED;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const wait = jest
    .spyOn(service as any, 'wait')
    .mockImplementation(async (ms) => {
      now += ms as number;
    });
  const cluster = {
    name: 'shop',
    kubeconfigEncrypted: 'sealed',
  } as ClusterEntity;
  const started = new Map([
    ['main', STARTED],
    ['worker-1', STARTED],
  ]);
  return { kubernetes, wait, run: () => service.waitFor(cluster, started) };
}

afterEach(() => jest.restoreAllMocks());

describe('waiting for a cluster that was started', () => {
  it('does not believe what the cluster said before it was turned off', async () => {
    const t = setup([
      new Error('connect ECONNREFUSED'),
      [node('main', AFTER), node('worker-1', BEFORE)],
      [node('main', AFTER), node('worker-1', AFTER)],
    ]);
    expect(await t.run()).toEqual([]);
    expect(t.wait).toHaveBeenCalledTimes(2);
  });

  it('asks again when a request is left without an answer', async () => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    const t = setup([[node('main', AFTER), node('worker-1', AFTER)]]);
    t.kubernetes.listNodes.mockReturnValueOnce(new Promise(() => undefined));
    const run = t.run();
    await jest.advanceTimersByTimeAsync(8_000);
    expect(await run).toEqual([]);
    expect(t.kubernetes.listNodes).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('names the server that did not come back', async () => {
    const t = setup([[node('main', AFTER), node('worker-1', AFTER, 'False')]]);
    expect(await t.run()).toEqual(['worker-1']);
    expect(t.kubernetes.listPodsEverywhere).not.toHaveBeenCalled();
  });

  it('names them all when the cluster never answers', async () => {
    const t = setup([new Error('connect ECONNREFUSED')]);
    expect(await t.run()).toEqual(['main', 'worker-1']);
  });

  it('clears the copies closed with their servers, and nothing else', async () => {
    const t = setup(
      [[node('main', AFTER), node('worker-1', AFTER)]],
      [
        pod('closed'),
        pod('running', { phase: 'Running' }),
        pod('evicted', { phase: 'Failed', reason: 'Evicted' }),
        pod('finished-job', { conditions: [] }, 'Job'),
        pod('failed-job', { phase: 'Failed' }, 'Job'),
      ],
    );
    await t.run();
    expect(
      t.kubernetes.deletePodAsSeen.mock.calls.map((c: any[]) => c[2].name),
    ).toEqual(['closed']);
  });
});

describe('what is said about a cluster that is still asleep', () => {
  it('tells one missing server from a cluster that does not answer', () => {
    expect(asleepMessage(['worker-1'], 2)).toContain('worker-1 has not come');
    expect(asleepMessage(['main', 'worker-1'], 2)).toContain('does not answer');
  });

  it('leaves alone a copy with no other in its place', () => {
    expect(closedWithItsServer({ status: {} } as V1Pod)).toBe(false);
  });
});
