jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import {
  ExecutorWorld,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import { asKnown, originalRuns, withFiles } from '../../testing/files-world';
import { STACK_ID } from '../../testing/stack-copy-world';
import { originalLives } from '../../testing/stop-world';
import type { InstanceData } from '../instance-data.core';
import type { PausedWorkload } from '../../../applications/services/volume-pause-lease.service';
import { installIdOf } from '../../../applications/services/application-grouping.core';
import { holdsOriginal } from './original-stop.core';

const APP = 'umami-umami';
const API = 'shop-api-k3x9ab';

let w: ExecutorWorld;
let original: ReturnType<typeof originalLives>;
let before: ReturnType<typeof original.now>;
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const did = () => w.cluster.happened;

async function world({ stops = true } = {}) {
  w = await executorWorld({ original: withFiles });
  const apps = w.tables.apps.filter(
    (a) => a.stackId === STACK_ID && !a.stackInstanceId,
  );
  originalRuns(w.cluster, apps);
  original = originalLives(w, apps);
  before = original.now();
  did().length = 0;
  w.cluster.made.length = 0;
  Object.assign(w.instance, {
    realData: {
      by: REQUESTER,
      confirmation: 'Shop',
      at: new Date().toISOString(),
      generation: 1,
      withoutAnonymization: true,
      databases: ['postgres', 'umami-db', APP].map((component) => ({
        component,
        use: 'copy',
      })),
      ...(stops ? { stopOriginal: { minutes: 3 } } : {}),
    },
    dataWanted: { again: { generation: 1, from: 'real' } },
  });
}

/** Passes until it stops asking, with what happens in between. */
async function driven(between: () => void | Promise<void> = () => undefined) {
  for (let i = 0; i < 90; i++) {
    try {
      const { state, againInMs } = await w.executor.advance(w.instance.id);
      if (againInMs === null) return state;
      w.settleReleases();
    } catch {
      await between();
      w.revive();
      continue;
    }
    await between();
  }
  throw new Error(`Still going: ${w.instance.lastError} ${did().join(', ')}`);
}
const appOf = (name: string) =>
  w.tables.apps.find((a) => a.stackId === STACK_ID && a.componentName === name);
const stop = () => data()?.real?.stop;
/** Every copy of the API is gone, and another one starts. */
const restarted = () =>
  w.lease.sweep('kc', { mode: 'orphaned', alive: new Set() });
const isBack = () => expect(original.now()).toEqual(before);

afterEach(() => {
  asKnown();
  jest.useRealTimers();
});

describe('a copy with the original stopped for the last of it', () => {
  it('is of one moment, and the original runs again as it was', async () => {
    await world();
    expect(await driven()).toBe(S.READY);
    expect(w.instance.lastError).toBeNull();
    expect(original.isOfOneMoment()).toBe(true);
    isBack();
    expect(stop()).toMatchObject({
      state: 'over',
      endedAt: expect.any(String),
    });
  });

  it('is not of one moment without it, and nothing of the original is touched', async () => {
    await world({ stops: false });
    expect(await driven()).toBe(S.READY);
    expect(original.isOfOneMoment()).toBe(false);
    expect(original.state.asked).toEqual([]);
    isBack();
  });

  it('stops only what writes, once each, and starts it with as much as it had', async () => {
    await world();
    await driven();
    const [umami] = before
      .map(([, name]) => name as string)
      .filter((name) => name.startsWith('umami') && !name.includes('db'));
    expect(original.state.asked.slice(0, 4).sort()).toEqual(
      [
        `${API} {"replicas":0}`,
        `${umami} {"replicas":0}`,
        'nightly {"suspend":true}',
        'by-default {"suspend":true}',
      ].sort(),
    );
    expect(original.state.asked).toHaveLength(8);
    expect(original.state.asked).toContain(`${API} {"replicas":2}`);
  });

  it('is said in the history of each application, once when it stops and once when it starts', async () => {
    await world();
    await driven();
    const said = w.history.map((h) => h.eventType);
    expect(said).toEqual(['stop', 'stop', 'start', 'start']);
  });

  describe('is looked at again by itself, for what is shown of it to be right', () => {
    const later = () => new Promise((r) => setTimeout(r, 20));
    const stopped = () => [API, APP].map((name) => appOf(asPart(name)).id);
    const asPart = (name: string) => (name === API ? 'api' : name);

    it('once it runs again, without anything waiting for that', async () => {
      await world();
      let isUp: (up: boolean) => void;
      const up = new Promise<boolean>((resolve) => (isUp = resolve));
      const asked = jest.spyOn(w.lease, 'waitUntilReady').mockReturnValue(up);
      expect(await driven()).toBe(S.READY);
      await later();
      expect(w.lookedAt).toEqual([]);
      isUp(true);
      await later();
      expect(w.lookedAt.sort()).toEqual(stopped().sort());
      // A schedule runs nothing now, so nothing of it is ever ready.
      const kinds = asked.mock.calls.flatMap(([, all]) =>
        all.map((one) => one.kind),
      );
      expect(new Set(kinds)).toEqual(new Set(['Deployment']));
    });

    it('also when it does not come back, which has to show', async () => {
      await world();
      jest.spyOn(w.lease, 'waitUntilReady').mockResolvedValue(false);
      await driven();
      await later();
      expect(w.lookedAt.sort()).toEqual(stopped().sort());
    });
  });

  it('does not stop it before everything else is ready', async () => {
    await world();
    await driven(() => {
      if (!holdsOriginal(stop())) return;
      const { runs, real } = data();
      expect(runs.find((r) => r.receives)?.waits).toBe(true);
      expect(real.awaiting).toHaveLength(2);
    });
    expect(stop()).toBeDefined();
  });

  it('leaves its place free: nothing of the copy but what copies starts before it is back', async () => {
    await world();
    let meanwhile = 0;
    const started = () => did().filter((d) => d.startsWith('release'));
    let before: string[] = [];
    await driven(() => {
      if (!stop()) before = started();
      if (!original.down().length) return;
      meanwhile++;
      expect(started()).toEqual(before);
    });
    expect(meanwhile).toBeGreaterThan(1);
    for (const app of [APP, 'api']) {
      expect(before).not.toContain(`release ${app}`);
      expect(started()).toContain(`release ${app}`);
    }
  });

  it('is asked again of whoever wanted it, right before', async () => {
    await world();
    w.access.refuses.add('scale:execute api');
    expect(await driven()).toBe(S.FAILED);
    expect(original.state.asked).toEqual([]);
    expect(w.instance.lastError).toContain('Not allowed to scale:execute');
  });

  it('does not stop it for somebody who asked long ago', async () => {
    await world();
    const { realData } = w.instance as unknown as { realData: { at: string } };
    realData.at = new Date(Date.now() - 7 * 3_600_000).toISOString();
    expect(await driven()).toBe(S.FAILED);
    expect(original.state.asked).toEqual([]);
    expect(w.instance.lastError).toContain('more than 6 hours ago');
  });

  it('does not wait longer than that for another copy it cannot see the end of', async () => {
    await world();
    const { realData } = w.instance as unknown as { realData: { at: string } };
    realData.at = new Date(Date.now() - 7 * 3_600_000).toISOString();
    const { check } = w.stops as unknown as { check: { otherOf: unknown } };
    check.otherOf = async () => ({ awaited: 'the cluster to answer' });
    expect(await driven()).toBe(S.FAILED);
    expect(original.state.asked).toEqual([]);
    expect(w.instance.lastError).toContain('more than 6 hours ago');
  });
});

describe('what goes on in the original', () => {
  it('ends first when it is a scheduled job, and none begins meanwhile', async () => {
    await world();
    original.run('nightly-1');
    let passes = 0;
    const state = await driven(() => {
      if (++passes < 20) expect(original.down()).toEqual([]);
      if (passes === 20) original.ends('nightly-1');
    });
    expect(state).toBe(S.READY);
    expect(original.isOfOneMoment()).toBe(true);
    isBack();
  });

  it('ends first when it is a release', async () => {
    await world();
    const api = w.tables.apps.find((a) => a.slug === API);
    const op = await w.ops.save(
      w.ops.create({
        operationType: 'APP_BACKUP_CREATE' as never,
        status: 'PENDING' as never,
        resourceId: api.id,
        metadata: {},
      }),
    );
    let passes = 0;
    const state = await driven(() => {
      if (++passes < 20) expect(original.down()).toEqual([]);
      if (passes === 20) op.status = 'COMPLETED' as never;
    });
    expect(state).toBe(S.READY);
    isBack();
  });

  it('ends first when it is of the catalog, whose install says so', async () => {
    await world();
    const install = { id: installIdOf(appOf(APP)) };
    expect(install.id).toEqual(expect.any(String));
    const op = await w.ops.save(
      w.ops.create({
        operationType: 'UNINSTALL_CATALOG_APP' as never,
        status: 'PENDING' as never,
        resourceId: install.id,
        metadata: {},
      }),
    );
    let passes = 0;
    const state = await driven(() => {
      if (++passes < 20) expect(original.down()).toEqual([]);
      if (passes === 20) op.status = 'FAILED' as never;
    });
    expect(state).toBe(S.READY);
    isBack();
  });

  it('gives the rest of it back when one of its applications is uninstalled meanwhile', async () => {
    await world();
    const umami = appOf(APP);
    let once = false;
    const state = await driven(() => {
      if (once || stop()?.state !== 'stopped') return;
      once = true;
      w.cluster.objects.delete(`Deployment/${umami.slug}`);
      umami.deletedAt = new Date();
    });
    expect(once).toBe(true);
    expect(state).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('did not stay stopped');
    const others = before.filter(([, name]) => name !== umami.slug);
    expect(others).toHaveLength(before.length - 1);
    expect(original.now()).toEqual(others);
  });

  it.each([
    ['somebody starts one of its applications', () => original.start(API)],
    ['one of them is started and stopped again', () => original.flickers(API)],
    [
      'a run of a schedule begins all the same',
      () => original.run('by-hand-1'),
    ],
  ])('makes the copy go when %s', async (_what, happens) => {
    await world();
    let once = false;
    const state = await driven(() => {
      if (once || stop()?.state !== 'stopped') return;
      once = true;
      happens();
    });
    expect(once).toBe(true);
    expect(state).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('did not stay stopped');
    expect(original.down()).toEqual([]);
    expect(did().filter((d) => d.startsWith('release'))).not.toContain(
      `release ${APP}`,
    );
  });
});

describe('right before it is stopped', () => {
  /** What stands in the way from then on, though the plan did not find it. */
  const lostBecause = async (why: RegExp, between?: () => void) => {
    expect(await driven(between)).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(why);
    expect(w.instance.lastError).toContain('was not stopped for this copy');
    expect(original.state.asked).toEqual([]);
    isBack();
  };
  const from = (ms: number) => new Date(Date.now() + ms);

  it('waits for a program of it that closes already', async () => {
    await world();
    original.state.pods[API] = {
      metadata: { deletionTimestamp: from(30_000) },
    };
    let passes = 0;
    const state = await driven(() => {
      if (++passes < 20) expect(original.down()).toEqual([]);
      if (passes === 20) original.state.pods = {};
    });
    expect(state).toBe(S.READY);
    expect(original.isOfOneMoment()).toBe(true);
    isBack();
  });

  it('is left alone when one of them does not end', async () => {
    await world();
    original.state.pods[API] = {
      metadata: { deletionTimestamp: from(-120_000) },
    };
    await lostBecause(/is closing and does not end/);
  });

  it('is left alone when its server does not answer', async () => {
    await world();
    original.state.silent = ['n7'];
    await lostBecause(/does not answer, so nobody could tell/);
  });

  it('is left alone when one of them left the stack, where nothing would hold it back', async () => {
    await world();
    const api = appOf('api');
    await lostBecause(/"api" is no longer in the stack/, () => {
      if (data()?.runs.length) api.stackId = null;
    });
  });

  it('is left alone when the messages of a queue would start it', async () => {
    await world();
    const api = w.tables.apps.find((a) => a.slug === API);
    api.scaling = { enabled: true, queue: { stream: 's' } as never };
    await lostBecause(/started by the messages in its queue/);
  });

  it.each(['@every 6h', 'CRON_TZ=Europe/Rome 0 5 * * *'])(
    'is left alone when nobody can tell when a job runs: %s',
    async (cron) => {
      await world();
      original.schedule('invoices', cron);
      before = original.now();
      await lostBecause(/cannot tell when "invoices" of "api" \("/);
    },
  );

  it('waits for a run that is due, and stops it once that is over', async () => {
    const at = Date.parse('2027-01-13T02:05:00Z');
    jest.useFakeTimers({
      now: at,
      doNotFake: ['setTimeout', 'setImmediate', 'nextTick', 'queueMicrotask'],
    });
    await world();
    original.schedule('invoices', '10 2 * * *');
    before = original.now();
    let passes = 0;
    const state = await driven(() => {
      if (++passes === 20) {
        jest.setSystemTime(at + 6 * 60_000);
        original.run('invoices-1');
      }
      if (passes < 25) expect(original.down()).toEqual([]);
      if (passes === 25) original.ends('invoices-1');
    });
    expect(state).toBe(S.READY);
    expect(stop().state).toBe('over');
    isBack();
  });

  describe('while another copy of the same stack is to stop it too', () => {
    const other = (at: number) =>
      w.tables.instances.push({
        ...w.instance,
        id: 'another',
        code: 'z9',
        state: S.PREPARING,
        dataWanted: null,
        realData: {
          at: new Date(at).toISOString(),
          generation: 1,
          stopOriginal: { minutes: 3 },
        },
        data: { renewed: 1, runs: [], real: { state: 'copying' } },
      } as never);

    it('gives way at once to the one that was asked first', async () => {
      await world();
      other(Date.now() - 60_000);
      let passes = 0;
      const state = await driven(() => void ++passes);
      expect(state).toBe(S.FAILED);
      expect(passes).toBeLessThan(20);
      expect(w.instance.lastError).toMatch(/"z9", is to stop the original too/);
      expect(original.state.asked).toEqual([]);
    });

    /** It failed days ago, and nobody goes on with it. */
    const failed = (workloads: PausedWorkload[]) => {
      other(Date.now() - 86_400_000);
      const row = w.tables.instances.at(-1) as unknown as {
        state: S;
        data: InstanceData;
      };
      const at = new Date(Date.now() - 86_400_000).toISOString();
      row.state = S.FAILED;
      Object.assign(row.data.real, {
        stop: { state: 'stopped', at, until: at, apps: [], workloads },
      });
      return row.data.real.stop;
    };

    it('goes on when what another one left open is over on the cluster', async () => {
      await world();
      const left = failed([
        {
          kind: 'Deployment',
          name: API,
          namespace: 'p-shop',
          replicas: 1,
          pausedAt: 'long ago',
        },
      ]);
      expect(await driven()).toBe(S.READY);
      expect(original.isOfOneMoment()).toBe(true);
      expect(left).toMatchObject({
        endedAt: expect.any(String),
        lost: expect.any(String),
      });
      isBack();
    });

    it('goes on when it was asked first itself', async () => {
      await world();
      other(Date.now() + 60_000);
      expect(await driven()).toBe(S.READY);
      isBack();
    });
  });
});

describe('the original comes back', () => {
  it('at once when the cluster does not let it be stopped whole', async () => {
    await world();
    const { mergePatchObject: change } = w.k8s as never as Record<string, any>;
    let refused = 0;
    Object.assign(w.k8s, {
      mergePatchObject: async (k: string, o: any) => {
        if (o.metadata.name === 'nightly' && o.spec?.suspend && ++refused) {
          throw new Error('denied');
        }
        return change(k, o);
      },
    });
    expect(await driven()).toBe(S.FAILED);
    expect(refused).toBe(1);
    expect(w.instance.lastError).toContain('could not be stopped');
    isBack();
  });

  it('when another copy stopped part of it first, and then it is its turn', async () => {
    await world();
    const { mergePatchObject: change } = w.k8s as never as Record<string, any>;
    const at = new Date().toISOString();
    const until = new Date(Date.now() + 60_000).toISOString();
    let theirs: PausedWorkload[] = [];
    Object.assign(w.k8s, {
      mergePatchObject: async (k: string, o: any) => {
        if (!theirs.length && o.spec?.replicas === 0) {
          const { kind, metadata } = o;
          const { name, namespace } = metadata;
          theirs = [{ kind, name, namespace, replicas: 2, pausedAt: at }];
          await w.lease.hold(k, theirs, { at, until });
        }
        return change(k, o);
      },
    });
    let passes = 0;
    const state = await driven(async () => {
      if (!theirs.length || ++passes > 5) return;
      expect(original.down()).toEqual([theirs[0].name]);
      expect(holdsOriginal(stop())).toBe(false);
      if (passes === 5) await w.lease.letGo('kc', theirs);
    });
    expect(passes).toBeGreaterThan(5);
    expect(state).toBe(S.READY);
    expect(original.isOfOneMoment()).toBe(true);
    isBack();
  });

  it('once for each of two copies that would stop it at the same moment', async () => {
    await world();
    const { advance } = w.stops;
    let met: Array<{ awaited: string | null; holds: boolean }> = [];
    let theirs: InstanceData;
    w.stops.advance = async (work, assertMayStop) => {
      const { stop: has, awaiting = [] } = work.data.real;
      if (met.length || has || awaiting.length < 2) {
        return advance.call(w.stops, work, assertMayStop);
      }
      theirs = structuredClone(work.data);
      const other = { ...work, data: theirs, save: async () => undefined };
      const both = [work, other];
      const said = await Promise.all(
        both.map((one) => advance.call(w.stops, one, assertMayStop)),
      );
      met = both.map(({ data: { real } }, i) => ({
        awaited: said[i],
        holds: holdsOriginal(real.stop),
      }));
      return said[0];
    };
    const state = await driven(async () => {
      if (!met.length || !holdsOriginal(theirs.real.stop)) return;
      await w.stops.giveBack('kc', theirs);
    });
    expect([state, w.instance.lastError]).toEqual([S.READY, null]);
    expect(met.filter((m) => m.holds)).toEqual([
      { awaited: 'the original to stop', holds: true },
    ]);
    expect(met.filter((m) => !m.holds)).toEqual([
      { awaited: 'another copy of the original to be over', holds: false },
    ]);
    expect(original.isOfOneMoment()).toBe(true);
    isBack();
  });

  it('after 15 minutes, though the copy is not over, which then goes', async () => {
    await world();
    const from = Date.now();
    let later = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => from + later);
    const { job: first } = w.cluster.waits;
    w.cluster.waits.job = (job) => first(job) || holdsOriginal(stop());
    const state = await driven(() => {
      if (holdsOriginal(stop())) later += 60_000;
    });
    expect(later).toBeLessThanOrEqual(16 * 60_000);
    jest.restoreAllMocks();
    expect(state).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('stopped for 15 minutes');
    isBack();
  });

  it.each(['is wanted no more', 'is asked for anew'])(
    'when the copy %s',
    async (what) => {
      await world();
      let once = false;
      const state = await driven(async () => {
        if (once || stop()?.state !== 'stopped') return;
        once = true;
        if (what === 'is asked for anew') {
          Object.assign(w.instance, {
            generation: 2,
            dataWanted: { again: { generation: 2, from: 'empty' } },
          });
          return;
        }
        expect(await w.copier.close('kc', 'i-shop-c0d3x1', data())).toBe(true);
        isBack();
      });
      expect(once).toBe(true);
      isBack();
      expect(state).toBe(what === 'is asked for anew' ? S.READY : S.FAILED);
    },
  );

  it('by itself once the cluster answers again, and says so meanwhile', async () => {
    await world();
    const from = Date.now();
    let later = 0;
    let isSilent = false;
    jest.spyOn(Date, 'now').mockImplementation(() => from + later);
    const state = await driven(() => {
      if (stop()?.state === 'stopped') isSilent = true;
      w.life.silent = isSilent;
      if (isSilent) later += 60_000;
    });
    expect(state).toBe(S.FAILED);
    expect(original.down()).not.toEqual([]);
    expect(w.instance.lastError).toMatch(
      /The original may still be stopped: .* once the cluster answers/,
    );
    w.life.silent = false;
    await w.lease.sweep('kc', { mode: 'expired' });
    isBack();
    jest.restoreAllMocks();
    Object.assign(w.instance, { state: S.REQUESTED, generation: 2 });
    await driven();
    expect(stop().endedAt).toBeDefined();
    isBack();
  });

  it('and what was held back may begin at once when the copy is lost, also if whoever found it dies', async () => {
    await world();
    let once = false;
    const { writeData } = w.instances;
    const written: Array<[string | undefined, boolean]> = [];
    w.instances.writeData = async (...asked) => {
      const { stop: has } = asked[1].real ?? {};
      const did = await writeData.apply(w.instances, asked);
      if (has?.lost) written.push([has.lost, !!has.endedAt]);
      // Dead right after it said so.
      if (has?.lost && written.length === 1) throw new Error('gone');
      return did;
    };
    const state = await driven(() => {
      if (once || stop()?.state !== 'stopped') return;
      once = true;
      original.start(API);
    });
    expect(written[0]).toEqual([
      expect.stringContaining('did not stay stopped'),
      true,
    ]);
    expect(state).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('did not stay stopped');
    expect(did()).not.toContain(`release ${APP}`);
  });

  it('after 15 minutes though its programs never end, but for what keeps files, which waits up to an hour', async () => {
    await world();
    original.state.neverEnds = true;
    const { slug: files } = appOf(APP);
    const from = Date.now();
    let minutes = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => from + minutes * 60_000);
    let lastDown = 0;
    const state = await driven(() => {
      if (original.down().includes(API)) lastDown = minutes;
      if (stop()) minutes++;
    });
    expect(state).toBe(S.FAILED);
    expect(lastDown).toBe(14);
    expect(minutes).toBeLessThan(44);
    const sweep = () => w.lease.sweep('kc', { mode: 'expired' });
    minutes = 44;
    await sweep();
    expect(original.down()).toEqual([files]);
    minutes = 47;
    await sweep();
    jest.restoreAllMocks();
    isBack();
  });

  it('when its programs do not end, and the copy goes', async () => {
    await world();
    original.state.neverEnds = true;
    const from = Date.now();
    let looked = 0;
    const state = await driven(() => {
      if (!holdsOriginal(stop())) return;
      jest.spyOn(Date, 'now').mockImplementation(() => from + 60_000 * looked);
      if (++looked > 5) original.state.neverEnds = false;
    });
    jest.restoreAllMocks();
    expect(state).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('did not stop within 3 minutes');
    isBack();
  });
});

/**
 * Dies at every call it makes. `ends`: what goes wrong, if anything, once the
 * original is stopped. `isGone`: with the worker, the whole of Flui.
 */
describe.each([
  ['the worker', false],
  ['Flui itself', true],
])(
  'the original always comes back when %s dies at any call',
  (_who, isGone) => {
    const outcomes: Array<[string, () => void]> = [
      ['all goes well', () => undefined],
      [
        'a database cannot be copied',
        () => w.cluster.fails.set('pg_dump', { exitCode: 4 }),
      ],
      [
        'its files went on changing',
        () => {
          w.cluster.fails.set('FLUI_TO_HOST', { exitCode: 4 });
          w.cluster.said.sent = 'FLUI_COPY_REFUSED=moved';
        },
      ],
    ];
    it.each(outcomes)(
      'and %s',
      async (_what, goesWrong) => {
        await world();
        goesWrong();
        let from = 1;
        const usual = await driven(() => {
          // Nothing of the original is touched before the pass this one ends.
          if (!stop()) from = w.life.calls;
        });
        expect(usual).toBe(_what === 'all goes well' ? S.READY : S.FAILED);
        isBack();
        const total = w.life.calls;
        const lost: string[] = [];
        expect(from).toBeLessThan(total);
        for (let dieAt = from; dieAt <= total; dieAt++) {
          await world();
          goesWrong();
          w.life.dieAt = dieAt;
          let died = '';
          const state = await driven(async () => {
            if (w.life.dead)
              died = `${dieAt} ${w.calls.slice(-2)} ${stop()?.state}`;
            // Whatever is stopped is written down as stopped, whoever looks.
            if (original.down().length) {
              expect([dieAt, holdsOriginal(stop())]).toEqual([dieAt, true]);
            }
            if (!w.life.dead || !isGone) return;
            w.revive();
            await restarted();
          });
          if (state !== usual) lost.push(`${died} ${w.instance.lastError}`);
          expect([dieAt, original.now()]).toEqual([dieAt, before]);
          if (state === S.READY) {
            expect([dieAt, original.isOfOneMoment()]).toEqual([dieAt, true]);
            expect([dieAt, usual]).toEqual([dieAt, S.READY]);
          }
        }
        if (isGone) return;
        // Half stopped, nobody can tell whether a person started the rest.
        expect(lost.length).toBeLessThan(25);
        for (const what of lost) {
          expect(what).toMatch(/ stopping The original did not stay stopped/);
        }
      },
      600_000,
    );
  },
);
