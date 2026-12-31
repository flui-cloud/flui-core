jest.mock('@kubernetes/client-node', () => ({}));

import { EMPTY, Observable, Subject, lastValueFrom, toArray } from 'rxjs';
import { LIVE_MS, LiveSample, TURN_MS } from '../utils/live-measure.core';
import { LiveEvent, NetworkLiveService } from './network-live.service';
import { NetworkProbeService, sourcesOf } from './network-probe.service';
import { MeasuredPlace } from './network-places.service';

const place = (
  id: string,
  address: string | null = '192.0.2.1',
  running = true,
) =>
  ({
    id,
    name: id,
    provider: 'hetzner',
    region: 'nbg1',
    running,
    address,
    port: 443,
    node: null,
    kubeconfig: id,
  }) as MeasuredPlace;

function setup(places = [place('a'), place('b'), place('c')]) {
  const row: { startedAt: Date | null; askedAt: Date | null } = {
    startedAt: null,
    askedAt: null,
  };
  const jobs = new Set<string>();
  const create = jest.fn(async ({ body }: any) => {
    const name = body.metadata.name;
    if (jobs.has(name)) throw Object.assign(new Error('exists'), { code: 409 });
    jobs.add(name);
  });
  const follow = jest.fn((): Observable<LiveSample> => EMPTY);
  const make = () =>
    new NetworkLiveService(
      {
        query: async (
          _sql: string,
          [, now, over, left]: [string, Date, Date, Date],
        ) => {
          if (!row.startedAt || row.startedAt <= over || row.askedAt! <= left) {
            row.startedAt = now;
            row.askedAt = now;
          }
        },
        update: async (_scope: unknown, change: { askedAt: Date }) => {
          row.askedAt = change.askedAt;
        },
        findOne: async () => (row.startedAt ? { ...row } : null),
      } as never,
      new NetworkProbeService(
        { read: async () => ({ places, left: 0 }) } as never,
        {
          getKubeClient: () => ({ batchApi: { createNamespacedJob: create } }),
        } as never,
        { follow } as never,
      ),
    );
  return { live: make(), again: make, create, jobs, follow };
}

describe('measuring live', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-30T20:00:00Z') });
  });
  afterEach(() => jest.useRealTimers());

  it('starts one program for each place that has something to measure', async () => {
    const { live, jobs } = setup();
    const state = await live.start('clusters');
    expect(jobs.size).toBe(2);
    expect(state).toEqual({
      until: '2026-12-30T20:10:00.000Z',
      leftMs: LIVE_MS,
      askAgainInMs: TURN_MS,
      notMeasuring: [],
    });
  });

  it('starts nothing twice, whoever asks and from whichever copy', async () => {
    const { live, again, jobs } = setup();
    await live.start('clusters');
    await live.start('clusters');
    await again().renew('clusters');
    await again().start('clusters');
    expect(jobs.size).toBe(2);
  });

  it('measures for ten minutes from the click even if the page never stops asking', async () => {
    const { live, jobs } = setup();
    await live.start('clusters');
    for (let i = 0; i < 40; i++) {
      jest.advanceTimersByTime(TURN_MS / 2);
      const state = await live.renew('clusters');
      if (i >= 19) expect(state.until).toBeNull();
    }
    expect(jobs.size).toBe(2 * 10);
  });

  it('does not make the ten minutes longer when somebody joins', async () => {
    const { live } = setup();
    const first = await live.start('clusters');
    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(TURN_MS);
      await live.renew('clusters');
    }
    expect((await live.start('clusters')).until).toBe(first.until);
  });

  it('gives the whole ten minutes when everybody had left', async () => {
    const { live } = setup();
    await live.start('clusters');
    jest.advanceTimersByTime(LIVE_MS - 20_000);
    expect((await live.start('clusters')).leftMs).toBe(LIVE_MS);
  });

  it('does not wait for a place that is slow to start', async () => {
    const { live, create } = setup();
    create.mockImplementationOnce(() => new Promise(() => undefined));
    const started = live.start('clusters');
    await jest.advanceTimersByTimeAsync(5_000);
    expect((await started).notMeasuring).toEqual(['a']);
  });

  it('starts nothing on its own: not on renew before a click, not on watching', async () => {
    const { live, create } = setup();
    expect((await live.renew('clusters')).until).toBeNull();
    jest.useRealTimers();
    const events = await lastValueFrom(live.watch('clusters').pipe(toArray()));
    expect(events.map((e) => e.type)).toEqual(['over']);
    expect(create).not.toHaveBeenCalled();
  });

  it('measures the rest when one place cannot start, and names it', async () => {
    const { live, create, jobs } = setup();
    create.mockRejectedValueOnce(new Error('unreachable'));
    expect((await live.start('clusters')).notMeasuring).toEqual(['a']);
    expect(jobs.size).toBe(1);
  });

  it('shares one reading among everyone who watches, and drops it with the last', async () => {
    const { live, follow } = setup([place('a'), place('b')]);
    await live.start('clusters');
    const output = new Subject<LiveSample>();
    let reading = 0;
    follow.mockImplementation(
      () =>
        new Observable((reader) => {
          reading++;
          const sub = output.subscribe(reader);
          return () => {
            reading--;
            sub.unsubscribe();
          };
        }),
    );
    const seen: LiveEvent[] = [];
    const one = live.watch('clusters').subscribe((e) => seen.push(e));
    const two = live.watch('clusters').subscribe((e) => seen.push(e));
    await jest.advanceTimersByTimeAsync(10);
    expect(reading).toBe(1);
    output.next({ link: 'a_b', at: 'now', ms: 4.3 });
    expect(seen).toHaveLength(2);
    one.unsubscribe();
    expect(reading).toBe(1);
    two.unsubscribe();
    expect(reading).toBe(0);
  });
});

describe('sourcesOf', () => {
  it('asks nothing of a cluster that is not running', () => {
    const read = sourcesOf([place('a'), place('b', null, false), place('c')]);
    expect(read.map(({ place: p }) => p.id)).toEqual(['a']);
  });

  it('leaves out what cannot be reached, and who is left with nothing', () => {
    const read = sourcesOf([place('a'), place('b', null), place('c')]);
    expect(
      read.map(({ place: p, others }) => [p.id, others.map((o) => o.id)]),
    ).toEqual([
      ['a', ['c']],
      ['b', ['c']],
    ]);
  });
});
