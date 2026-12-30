jest.mock('@kubernetes/client-node', () => ({}));

import { InstanceJobsService } from './instance-jobs.service';
import type { StepJob } from './step-job.core';

const JOB = {
  run: { id: 'r1', kind: 'copy', component: 'a' },
  namespace: 'p-shop',
  pod: { containers: [{ name: 'step' }] },
  container: 'step',
  image: 'x',
  files: { main: 'true', needles: 'secret' },
} as StepJob;

/** One cluster, and a worker that is overtaken when it asks for the nth time. */
const world = (overtakenAt = 0) => {
  const objects = new Map<string, any>();
  let asked = 0;
  const k8s = {
    applyManifest: async (_k: string, manifest: string) => {
      const o = JSON.parse(manifest);
      objects.set(o.kind, o);
    },
    createObject: async (_k: string, o: any) => {
      if (objects.has(o.kind)) throw Object.assign(new Error(), { code: 409 });
      o.metadata.uid = 'u1';
      objects.set(o.kind, o);
    },
    getResource: async (_k: string, kind: string) => objects.get(kind) ?? null,
  };
  const service = new InstanceJobsService(k8s as never);
  const start = () =>
    service.start('kc', JOB, async () => {
      if (++asked === overtakenAt) throw new Error('overtaken');
    });
  return { objects, start, service, k8s };
};

describe('a job whose program never began', () => {
  /** As the cluster has it once what comes before the program ended badly. */
  const pod = (ended: object) => ({
    metadata: { name: 'p1' },
    status: {
      phase: 'Failed',
      initContainerStatuses: [{ name: 'before', state: { terminated: ended } }],
      containerStatuses: [
        { name: 'step', state: { waiting: { reason: 'PodInitializing' } } },
      ],
    },
  });
  const stateOf = (found: object) => {
    const service = new InstanceJobsService({
      getResource: async () => ({
        status: { conditions: [{ type: 'Failed', status: 'True' }] },
      }),
      listPodsByLabel: async () => [found],
      getPodLogs: async () => {
        throw new Error('container "step" is waiting to start');
      },
    } as never);
    const run = { id: 'r1', kind: 'copy' as const };
    return service.stateOf('kc', 'p', run, [], { mustAnswer: true });
  };

  it('has failed, though it has no output to read', async () => {
    expect(await stateOf(pod({ exitCode: 4 }))).toMatchObject({
      is: 'failed',
      raw: '',
      untouched: true,
    });
  });

  it('is asked for its output as long as it may have one', async () => {
    await expect(stateOf(pod({ exitCode: 0 }))).rejects.toThrow('waiting');
  });
});

describe('a load one half of which died', () => {
  const stateOf = async (
    fetch: object,
    unchanged = true,
    step: object = { running: {} },
  ) => {
    const deleted: string[] = [];
    const service = new InstanceJobsService({
      getResource: async () => ({ status: { active: 1 } }),
      listPodsByLabel: async () => [
        {
          metadata: { name: 'p1' },
          spec: { nodeName: 'n1' },
          status: {
            phase: 'Running',
            containerStatuses: [
              { name: 'step', state: step },
              { name: 'fetch', state: fetch },
            ],
          },
        },
      ],
      getPodLogs: async () => '',
      deletePodAsSeen: async () => {
        if (unchanged) deleted.push('p1');
        return unchanged;
      },
    } as never);
    const run = { id: 'r1', kind: 'copy' as const };
    return { state: await service.stateOf('kc', 'p', run, []), deleted };
  };
  const killed = { terminated: { exitCode: 137, reason: 'OOMKilled' } };

  it('fails at once also when what loads is the one that was killed', async () => {
    const { state, deleted } = await stateOf({ running: {} }, true, killed);
    expect(state).toMatchObject({ is: 'failed', untouched: false });
    expect(state).toHaveProperty('reason', expect.stringMatching(/^Loading/));
    expect(deleted).toEqual(['p1']);
  });

  it('fails at once and says why, and waits when it goes on', async () => {
    const { state, deleted } = await stateOf(killed);
    expect(state).toMatchObject({ is: 'failed', untouched: false });
    expect(state).toHaveProperty(
      'reason',
      expect.stringContaining('all the memory'),
    );
    expect(deleted).toEqual(['p1']);
    for (const [fetch, unchanged] of [
      [{ running: {} }, true],
      [{ terminated: { exitCode: 0 } }, true],
      [killed, false],
    ] as const) {
      const going = await stateOf(fetch, unchanged);
      expect([going.state.is, going.deleted]).toEqual(['going', []]);
    }
  });
});

describe('a job whose pod the cluster does not make', () => {
  const INVALID =
    'Error creating: Pod "flui-copy-r1-x" is invalid: spec.containers[0].resources.requests: Invalid value: "11Gi"';
  const FULL =
    'Error creating: pods "flui-copy-r1-x" is forbidden: exceeded quota: q';
  const stateOf = (message: string, seconds: number, status = {}) =>
    new InstanceJobsService({
      getResource: async () => ({
        metadata: { creationTimestamp: new Date(Date.now() - seconds * 1000) },
        status,
      }),
      listPodsByLabel: async () => [],
      listEventsFor: async (_k: string, _n: string, name: string) =>
        name === 'flui-copy-r1'
          ? [{ type: 'Warning', reason: 'FailedCreate', message }]
          : [],
    } as never).stateOf('kc', 'p', { id: 'r1', kind: 'copy' }, []);

  it('has failed, and says so without waiting for its time to be up', async () => {
    const state = await stateOf(INVALID, 90);
    expect(state).toMatchObject({ is: 'failed', untouched: true });
    expect((state as { reason: string }).reason).toMatch(/did not accept it/);
    expect(JSON.stringify(state)).not.toMatch(/Pod|spec\.|11Gi/);
  });

  it.each([
    ['was only just asked for', INVALID, 5, {}],
    ['waits for room that others may free', FULL, 90, {}],
    ['had one before', INVALID, 90, { failed: 1 }],
  ])('goes on when it %s', async (_what, message, seconds, status) => {
    expect((await stateOf(message, seconds, status)).is).toBe('going');
  });
});

describe('what a job reads', () => {
  it('is not there, nor is the job, of a worker that was overtaken before', async () => {
    const { objects, start } = world(1);
    await expect(start()).rejects.toThrow('overtaken');
    expect([...objects.keys()]).toEqual([]);
  });

  it('is never written by a worker that was overtaken meanwhile', async () => {
    const { objects, start } = world(2);
    await expect(start()).rejects.toThrow('overtaken');
    expect([...objects.keys()]).toEqual(['Job']);
  });

  it('belongs to the job, and goes with it when nobody is left to take it away', async () => {
    const { objects, start } = world();
    await start();
    expect([...objects.keys()]).toEqual(['Job', 'Secret']);
    expect(objects.get('Secret').metadata.ownerReferences).toEqual([
      { apiVersion: 'batch/v1', kind: 'Job', name: 'flui-copy-r1', uid: 'u1' },
    ]);
  });

  it('is given to one that waits for it since Flui stopped between the two', async () => {
    const { objects, start, service } = world(2);
    const run = { id: 'r1', kind: 'copy' as const };
    await start().catch(() => undefined);
    expect(await service.hasFiles('kc', 'p-shop', run)).toBe(false);
    await start();
    expect(await service.hasFiles('kc', 'p-shop', run)).toBe(true);
    expect(objects.get('Secret').metadata.ownerReferences[0].uid).toBe('u1');
  });

  it('is not written for a job that went meanwhile', async () => {
    const { objects, start, k8s } = world();
    k8s.createObject = async () => undefined;
    await start();
    expect([...objects.keys()]).toEqual([]);
  });
});
