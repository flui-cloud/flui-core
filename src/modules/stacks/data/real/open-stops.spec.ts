jest.mock('@kubernetes/client-node', () => ({}));

import { VolumePauseLeaseService } from '../../../applications/services/volume-pause-lease.service';
import { PAUSED_AT_ANNOTATION } from '../../../infrastructure/shared/utils/volume-pause-marks';
import { StackInstanceEntity } from '../../entities/stack-instance.entity';
import { StackEntity } from '../../entities/stack.entity';
import { OpenStopsService } from './open-stops.service';
import { OriginalStopCheckService } from './original-stop-check.service';

const AT = '2026-12-20T10:00:00.000Z';
const PAST = '2026-12-20T10:15:00.000Z';

function world({ permanent = false, stop = {}, cluster = {} } = {}) {
  const left: Record<string, unknown> = {
    state: 'stopped',
    at: AT,
    until: PAST,
    apps: ['a'],
    workloads: ['web', 'files'].map((name) => ({
      app: `app-${name}`,
      kind: 'Deployment',
      name,
      namespace: 'p',
      replicas: 1,
      pausedAt: AT,
    })),
    ...stop,
  };
  const data = { runs: [], real: { state: 'cleared', stop: left } };
  const instances = [
    { id: 'i', code: 'z9', clusterId: 'c1', state: 'failed', data },
  ];
  const stacks = [
    {
      id: 's2',
      name: 'z9',
      clusterId: 'c1',
      cloning: { state: 'failed', from: { stackId: 's1' }, data },
    },
  ];
  const paused = new Set<string>();
  const state = { silent: false, hangs: false, cluster: { ...cluster } };
  const getResource = jest.fn(async (_k: string, _kind: string, n: string) => {
    if (state.hangs) await new Promise(() => undefined);
    if (state.silent) throw new Error('connect ETIMEDOUT');
    return {
      metadata: {
        annotations: { [PAUSED_AT_ANNOTATION]: paused.has(n) && AT },
      },
      spec: { replicas: paused.has(n) ? 0 : 1 },
      status: { readyReplicas: paused.has(n) ? 0 : 1 },
    };
  });
  const rowsOf = (entity: unknown) =>
    (entity === StackEntity) === permanent
      ? structuredClone(permanent ? stacks : instances)
      : [];
  const written: Array<{ entity: unknown; set: any }> = [];
  const lookedAt: string[] = [];
  const manager = {
    query: async () => [{ stackId: 's1' }],
    find: async (entity: unknown) => rowsOf(entity),
    findOne: async (entity: unknown) => rowsOf(entity)[0] ?? null,
    update: async (entity: unknown, _where: unknown, set: any) => {
      written.push({ entity, set });
      Object.assign(left, (set.data ?? set.cloning.data).real.stop);
    },
    transaction: (work: (m: unknown) => unknown) => work(manager),
  };
  const lease = new VolumePauseLeaseService({ getResource } as never);
  const open = new OpenStopsService(
    {
      manager,
      findOne: async () => ({
        status: 'ready',
        kubeconfigEncrypted: 'k',
        ...state.cluster,
      }),
    } as never,
    { decrypt: (sealed: string) => sealed } as never,
    lease,
    { reconcileObserved: async (id: string) => lookedAt.push(id) } as never,
  );
  const check = new OriginalStopCheckService(
    { manager } as never,
    {} as never,
    open,
  );
  const inTheWay = () => check.otherOf('k', 's1', null);
  return {
    left,
    paused,
    state,
    getResource,
    written,
    lookedAt,
    open,
    inTheWay,
  };
}

const later = () => new Promise((r) => setTimeout(r, 20));

describe('a stop left open by a copy that failed', () => {
  it.each([false, true])(
    'is over once the original runs again, and is in nobody’s way: permanent %s',
    async (permanent) => {
      const w = world({ permanent });
      expect(await w.inTheWay()).toBeNull();
      expect(w.left).toMatchObject({
        endedAt: expect.any(String),
        lost: expect.stringContaining('the copy was not over'),
      });
      expect(w.written.map((one) => one.entity)).toEqual([
        permanent ? StackEntity : StackInstanceEntity,
      ]);
    },
  );

  it('is ended by itself too, when nobody asks', async () => {
    const w = world();
    await w.open.round();
    expect(w.left.endedAt).toEqual(expect.any(String));
    await later();
    expect(w.lookedAt.sort()).toEqual(['app-files', 'app-web']);
  });

  it('is not said to be lost when all of it had been copied', async () => {
    const w = world({ stop: { state: 'over' } });
    await w.open.round();
    expect(w.left.endedAt).toEqual(expect.any(String));
    expect(w.left.lost).toBeUndefined();
  });

  it('goes on while one of them is still stopped', async () => {
    const w = world();
    w.paused.add('files');
    expect((await w.inTheWay()).why).toMatch(/not all of it started again yet/);
    await w.open.round();
    expect(w.left.endedAt).toBeUndefined();
  });

  it('is not said to go on when the cluster does not answer', async () => {
    const w = world();
    w.state.silent = true;
    const found = await w.inTheWay();
    expect(found.why).toMatch(/could not see whether it runs again/);
    expect(found.why).not.toMatch(/stopped now/);
    expect(found.awaited).toEqual(expect.any(String));
    expect(w.left.endedAt).toBeUndefined();
  });

  it('does not keep whoever asks waiting for a cluster that is off', async () => {
    jest.useFakeTimers();
    const w = world();
    w.state.hangs = true;
    const asked = w.inTheWay();
    await jest.advanceTimersByTimeAsync(6_000);
    expect((await asked).why).toMatch(/could not see/);
    jest.useRealTimers();
  });

  it('is over with the cluster of the original', async () => {
    const w = world({ cluster: { status: 'deleted' } });
    w.state.silent = true;
    await w.open.round();
    expect(w.left.endedAt).toEqual(expect.any(String));
  });

  it('is not looked at before its time, when it is in the way', async () => {
    const until = new Date(Date.now() + 60_000).toISOString();
    const w = world({ stop: { until } });
    expect((await w.inTheWay()).why).toMatch(/has the original stopped now/);
    await w.open.round();
    expect(w.getResource).not.toHaveBeenCalled();
    expect(w.left.endedAt).toBeUndefined();
  });
});
