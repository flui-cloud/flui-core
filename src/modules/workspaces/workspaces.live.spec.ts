import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { entities } from '../../config/entities';
import { InboxNote } from '../inbox/inbox.core';
import { WorkspaceJobRunEntity } from './entities/workspace-job-run.entity';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceUseEntity } from './entities/workspace-use.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import { WorkspaceNewsService } from './workspace-news.service';
import { WorkspaceScheduleService } from './workspace-schedule.service';
import { WorkspaceWatchService } from './workspace-watch.service';
import { workspaceNamespace } from './workspace-manifests';
import { START_LIMIT_MS } from './workspaces.core';

jest.mock('@kubernetes/client-node', () => ({}));
jest.setTimeout(30_000);

/** Held rows, reservations and one row for each appointment only mean something on the real schema. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

const MINUTE = 60_000;
const NINE = new Date('2027-01-12T08:00:00Z');
const before = (minutes: number) => new Date(NINE.getTime() - minutes * MINUTE);
const after = (minutes: number) => before(-minutes);

/** The cluster, as far as one Workspace can tell. */
class Lab {
  on = false;
  generation = 0;
  startsAfter = 0;
  isolated = true;
  room = true;
  busy: string[] | null = [];
  boot = 1;
  starts = 0;
  problem: string | null = null;
  clusterDeleted = false;
  /** What `workspace-job` keeps: one folder for each appointment. */
  folders = new Map<string, { boot: number; code?: number }>();
  ran: string[] = [];
  failLaunch: 'before' | 'after' | null = null;
  private readyAt = 0;

  runtime = {
    isolated: () => Promise.resolve(this.isolated),
    isolationAnswer: () => Promise.resolve(this.isolated ? 'on' : 'off'),
    roomFor: () =>
      Promise.resolve(
        this.room
          ? { fits: true, servers: ['one'] }
          : { fits: false, reason: 'not_now' },
      ),
    prepare: () => Promise.resolve(),
    fence: () => Promise.resolve(),
    clusterDeleted: () => Promise.resolve(this.clusterDeleted),
    removeAll: () => {
      if (this.clusterDeleted) return Promise.reject(new Error('no answer'));
      this.on = false;
      return Promise.resolve(true);
    },
    setMachine: (row: WorkspaceEntity, on: boolean) => {
      if (on && !this.on) {
        this.starts++;
        this.boot++;
        this.readyAt = Date.now() + this.startsAfter;
      }
      this.on = on;
      this.generation = row.generation;
      return Promise.resolve();
    },
    machine: () => {
      if (!this.on) return Promise.resolve({ state: 'none' });
      if (Date.now() < this.readyAt) {
        return Promise.resolve({ state: 'coming', problem: this.problem });
      }
      return Promise.resolve({
        state: 'ready',
        pod: 'p',
        generation: this.generation,
        restarts: 0,
      });
    },
    activity: () =>
      Promise.resolve(
        this.busy && {
          busy: this.busy,
          terminals: [],
          at: new Date().toISOString(),
        },
      ),
    run: (_: WorkspaceEntity, command: string[]) => {
      const [, what, id] = command;
      if (what === 'start') {
        if (this.failLaunch === 'before') throw new Error('cut');
        if (!this.folders.has(id)) {
          this.folders.set(id, { boot: this.boot });
          this.ran.push(id);
        }
        if (this.failLaunch === 'after') throw new Error('cut');
      }
      return Promise.resolve(JSON.stringify(this.report(id)));
    },
  };

  finish(code = 0) {
    for (const folder of this.folders.values()) folder.code ??= code;
  }

  private report(id: string) {
    const folder = this.folders.get(id);
    if (!folder) return { state: 'absent' };
    if (folder.code !== undefined) return { state: 'done', code: folder.code };
    return { state: folder.boot === this.boot ? 'running' : 'interrupted' };
  }
}

live('Workspaces on Postgres', () => {
  let db: DataSource;
  const ada = randomUUID();
  const cluster = randomUUID();
  let lab: Lab;
  let told: InboxNote[];
  let allowed: boolean;

  const workspaces = () => db.getRepository(WorkspaceEntity);
  const jobs = () => db.getRepository(WorkspaceJobEntity);
  const runs = () => db.getRepository(WorkspaceJobRunEntity);
  const uses = () => db.getRepository(WorkspaceUseEntity);

  /** One copy of the API; every copy sees the same cluster and the same rows. */
  const copy = () => {
    const news = new WorkspaceNewsService({
      put: (note: InboxNote) => Promise.resolve(void told.push(note)),
    } as never);
    const owners = {
      current: () => Promise.resolve(allowed ? { userId: ada } : null),
    } as never;
    const nothing = () => Promise.resolve();
    const lifecycle = new WorkspaceLifecycleService(
      workspaces(),
      uses(),
      runs(),
      db,
      lab.runtime as never,
      { takeBack: nothing, handOver: nothing, revoke: nothing } as never,
      owners,
      news,
      { hold: nothing } as never,
    );
    lifecycle.stepMs = 20;
    const schedule = new WorkspaceScheduleService(
      jobs(),
      runs(),
      db,
      lifecycle,
      lab.runtime as never,
      owners,
      news,
    );
    const watch = new WorkspaceWatchService(
      workspaces(),
      jobs(),
      lifecycle,
      lab.runtime as never,
      owners,
      news,
      { look: () => Promise.resolve([]) } as never,
    );
    return { lifecycle, schedule, watch };
  };

  const workspace = (over: Partial<WorkspaceEntity> = {}) => {
    const id = randomUUID();
    return workspaces().save(
      workspaces().create({
        id,
        ownerUserId: ada,
        ownerRoles: {},
        clusterId: cluster,
        name: 'Bench',
        namespace: workspaceNamespace(id),
        uid: 200_000 + Math.floor(Math.random() * 700_000),
        size: 'small',
        filesGb: 5,
        idleMinutes: 30,
        ...over,
      }),
    );
  };
  const job = (w: WorkspaceEntity, over: Partial<WorkspaceJobEntity> = {}) =>
    jobs().save(
      jobs().create({
        workspaceId: w.id,
        name: 'Morning check',
        command: 'true',
        folder: '/work',
        cron: '0 9 * * *',
        timezone: 'Europe/Rome',
        enabled: true,
        lateMinutes: 30,
        timeoutMinutes: 60,
        nextAt: NINE,
        ...over,
      }),
    );
  const now = (w: WorkspaceEntity) =>
    workspaces().findOneByOrFail({ id: w.id });
  const runsOf = (w: WorkspaceEntity) =>
    runs().find({ where: { workspaceId: w.id }, order: { dueAt: 'ASC' } });

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [...entities],
      synchronize: false,
      extra: { max: 20 },
    }).initialize();
    await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      ada,
      `${ada}@example.test`,
    ]);
    await db.query(
      `INSERT INTO infrastructure_clusters (id, name, provider, region, "nodeSize", "k3sTokenEncrypted") VALUES ($1, $2, 'hetzner', 'fsn1', 'cpx22', 'x')`,
      [cluster, `c-${cluster}`],
    );
  });

  beforeEach(async () => {
    await db.query(`DELETE FROM workspaces WHERE "ownerUserId" = $1`, [ada]);
    lab = new Lab();
    told = [];
    allowed = true;
  });

  afterAll(async () => {
    await db.query(`DELETE FROM users WHERE id = $1`, [ada]);
    await db.query(`DELETE FROM workspaces WHERE "clusterId" = $1`, [cluster]);
    await db.query(`DELETE FROM infrastructure_clusters WHERE id = $1`, [
      cluster,
    ]);
    await db.destroy();
  });

  describe('Turning one on', () => {
    it('starts it once for a phone, a computer and two copies of Flui', async () => {
      const w = await workspace();
      const [a, b] = [copy(), copy()];
      await Promise.all(
        [a, b, a, b].map(({ lifecycle }, i) =>
          lifecycle.takeUp(w.id, {
            kind: 'terminal',
            ref: `t${i}`,
            seconds: 90,
          }),
        ),
      );
      await Promise.all([a.lifecycle.idle(), b.lifecycle.idle()]);
      await a.lifecycle.sweep();
      await a.lifecycle.idle();
      const row = await now(w);
      expect(row.status).toBe('running');
      expect(row.generation).toBe(1);
      expect(lab.starts).toBe(1);
      expect(await uses().countBy({ workspaceId: w.id })).toBe(4);
    });

    it('asks again whether it may start when it went off since it was looked at', async () => {
      const w = await workspace({ status: 'running', generation: 1 });
      const { lifecycle } = copy();
      const inside = lifecycle as unknown as {
        workspaces: { findOneByOrFail: (by: object) => Promise<unknown> };
      };
      const real = inside.workspaces;
      let first = true;
      inside.workspaces = Object.assign(Object.create(real) as typeof real, {
        findOneByOrFail: async (by: object) => {
          const seen = await real.findOneByOrFail(by);
          if (first)
            await workspaces().update({ id: w.id }, { status: 'stopped' });
          first = false;
          return seen;
        },
      });
      lab.isolated = false;
      await expect(lifecycle.takeUp(w.id)).rejects.toMatchObject({
        response: { code: 'SERVERS_NOT_ISOLATED' },
      });
      expect((await now(w)).status).toBe('stopped');
    });

    it('goes off when its servers no longer say they keep things apart', async () => {
      const w = await workspace();
      const { lifecycle, watch } = copy();
      await lifecycle.takeUp(w.id);
      await lifecycle.idle();
      lab.isolated = false;
      const start = Date.now();
      await watch.look(new Date(start));
      expect((await now(w)).status).toBe('running');
      lab.isolated = true;
      await watch.look(new Date(start + 11 * MINUTE));
      lab.isolated = false;
      await watch.look(new Date(start + 12 * MINUTE));
      expect((await now(w)).status).toBe('running');
      await watch.look(new Date(start + 23 * MINUTE));
      await lifecycle.idle();
      expect(await now(w)).toMatchObject({
        status: 'stopped',
        reason: 'not_isolated',
      });
      expect(told.at(-1)?.body).toContain('apart');
    });

    it('is refused where servers are not isolated or memory is short, and says which', async () => {
      const w = await workspace();
      const { lifecycle } = copy();
      lab.isolated = false;
      await expect(lifecycle.takeUp(w.id)).rejects.toMatchObject({
        response: { code: 'SERVERS_NOT_ISOLATED' },
      });
      lab.isolated = true;
      lab.room = false;
      await expect(lifecycle.takeUp(w.id)).rejects.toMatchObject({
        response: { code: 'NO_ROOM_FOR_WORKSPACE' },
      });
      expect((await now(w)).status).toBe('stopped');
      expect(lab.starts).toBe(0);
    });

    it('says memory is short when another one took it meanwhile', async () => {
      const w = await workspace();
      const { lifecycle } = copy();
      await lifecycle.takeUp(w.id);
      lab.room = false;
      await lifecycle.idle();
      expect(await now(w)).toMatchObject({
        status: 'failed',
        reason: 'no_room',
      });
      expect(lab.starts).toBe(0);
    });

    it('gives the last place to one of two that start together', async () => {
      const [a, b] = [await workspace(), await workspace()];
      const { lifecycle } = copy();
      // One place, and a look at the server that takes a while.
      const placed = new Map<string, number>();
      Object.assign(lab.runtime, {
        roomFor: async (_c: string, _s: string, namespace: string) => {
          const free = [...placed].every(([n, g]) => !g || n === namespace);
          await new Promise((resolve) => setTimeout(resolve, 30));
          return free
            ? { fits: true, servers: ['one'] }
            : { fits: false, reason: 'not_now' };
        },
        setMachine: async (row: WorkspaceEntity, on: boolean) => {
          placed.set(row.namespace, on ? row.generation : 0);
        },
        machine: async (row: WorkspaceEntity) =>
          placed.get(row.namespace)
            ? {
                state: 'ready',
                pod: 'p',
                generation: placed.get(row.namespace),
                restarts: 0,
              }
            : { state: 'none' },
      });
      await Promise.all([lifecycle.takeUp(a.id), lifecycle.takeUp(b.id)]);
      await lifecycle.idle();
      expect([...placed.values()].filter(Boolean)).toHaveLength(1);
      const ends = [(await now(a)).status, (await now(b)).status].sort();
      expect(ends).toEqual(['failed', 'running']);
    });

    it('stays off while whoever runs the installation holds it', async () => {
      const w = await workspace({ blockedAt: new Date() });
      await expect(copy().lifecycle.takeUp(w.id)).rejects.toMatchObject({
        response: { code: 'WORKSPACE_BLOCKED' },
      });
      expect(lab.starts).toBe(0);
    });

    it('gives up after its limit, says why once, and can be tried again', async () => {
      const w = await workspace({
        status: 'starting',
        generation: 1,
        statusSince: new Date(Date.now() - START_LIMIT_MS - 1_000),
      });
      lab.startsAfter = 3_600_000;
      lab.problem = 'volume_unavailable';
      await lab.runtime.setMachine(w, true);
      const { lifecycle } = copy();
      await lifecycle.sweep();
      await lifecycle.idle();
      expect(await now(w)).toMatchObject({
        status: 'failed',
        reason: 'volume_unavailable',
      });
      expect(told).toHaveLength(1);
      lab.startsAfter = 0;
      await lifecycle.takeUp(w.id);
      await lifecycle.idle();
      expect((await now(w)).status).toBe('running');
    });

    it('goes off by itself when its owner may no longer have one', async () => {
      const w = await workspace();
      allowed = false;
      const { lifecycle } = copy();
      await lifecycle.takeUp(w.id);
      await lifecycle.idle();
      expect(await now(w)).toMatchObject({
        status: 'stopped',
        reason: 'access_lost',
      });
    });
  });

  describe('Turning one off', () => {
    const idle = (over: Partial<WorkspaceEntity> = {}) => {
      lab.on = true;
      return workspace({
        status: 'running',
        generation: 1,
        lastUsedAt: new Date(Date.now() - 31 * MINUTE),
        ...over,
      });
    };

    it('happens after its minutes without use', async () => {
      const w = await idle();
      const { watch, lifecycle } = copy();
      await watch.look();
      await lifecycle.idle();
      expect(await now(w)).toMatchObject({ status: 'stopped', reason: 'idle' });
    });

    it('does not happen when somebody opens it between the look and the stop', async () => {
      const w = await idle();
      const { lifecycle } = copy();
      const decidedOn = await now(w);
      await lifecycle.takeUp(w.id, {
        kind: 'terminal',
        ref: 'late',
        seconds: 90,
      });
      expect(await lifecycle.stopIdle(decidedOn)).toBe(false);
      expect((await now(w)).status).toBe('running');
    });

    it('waits for a silent program, and for what cannot be read', async () => {
      const w = await idle();
      const { watch } = copy();
      lab.busy = ['claude'];
      await watch.look();
      expect((await now(w)).status).toBe('running');
      await workspaces().update(
        { id: w.id },
        { lastUsedAt: new Date(Date.now() - 31 * MINUTE) },
      );
      lab.busy = null;
      await watch.look();
      expect((await now(w)).status).toBe('running');
    });

    it('lets each use go on its own, and forgets one whose holder vanished', async () => {
      const w = await idle({ lastUsedAt: new Date() });
      const { lifecycle } = copy();
      const use = (ref: string, seconds = 90) =>
        ({ kind: 'terminal', ref, seconds }) as const;
      await lifecycle.takeUp(w.id, use('phone'));
      await lifecycle.takeUp(w.id, use('computer'));
      await lifecycle.takeUp(w.id, use('gone', 0));
      expect((await lifecycle.countUses(w.id)).total).toBe(2);
      await lifecycle.release(w.id, 'terminal', 'phone');
      expect((await lifecycle.countUses(w.id)).total).toBe(1);
    });

    it('turns round when it is wanted while it goes off', async () => {
      const w = await idle();
      const { lifecycle } = copy();
      await lifecycle.stop(w.id);
      await lifecycle.takeUp(w.id);
      await lifecycle.idle();
      expect(await now(w)).toMatchObject({
        status: 'running',
        generation: 2,
      });
    });

    it('goes with its cluster, and its owner is told', async () => {
      const w = await idle();
      const other = await workspace({ status: 'running' });
      const { lifecycle } = copy();
      const mark = (status: string) =>
        db.query(
          `UPDATE infrastructure_clusters SET status = $1 WHERE id = $2`,
          [status, cluster],
        );
      await mark('deleting');
      await lifecycle.sweep();
      await lifecycle.idle();
      expect(await workspaces().countBy({ ownerUserId: ada })).toBe(2);
      try {
        await mark('deleted');
        lab.clusterDeleted = true;
        await lifecycle.sweep();
        await lifecycle.idle();
      } finally {
        await mark('ready');
      }
      expect(await workspaces().countBy({ ownerUserId: ada })).toBe(0);
      expect(told.map((n) => n.topicKey).sort()).toEqual(
        [w.id, other.id].map((id) => `workspace:${id}:start`).sort(),
      );
      expect(told[0].link).toBe('/workspaces');
    });

    it('deletes everything, whatever was asked of it meanwhile', async () => {
      const w = await idle();
      await job(w);
      const { lifecycle, schedule } = copy();
      await lifecycle.remove(w.id);
      await expect(lifecycle.takeUp(w.id)).rejects.toBeDefined();
      await lifecycle.idle();
      await schedule.sweep(NINE);
      expect(await workspaces().countBy({ id: w.id })).toBe(0);
      expect(await jobs().countBy({ workspaceId: w.id })).toBe(0);
      expect(lab.ran).toHaveLength(0);
    });
  });

  describe('Scheduled jobs', () => {
    /** On, when it had to be started, without waiting for the next look. */
    const settled = async (one: ReturnType<typeof copy>) => {
      await one.lifecycle.idle();
    };

    it('starts it two minutes before, runs at the hour and once', async () => {
      const w = await workspace();
      await job(w);
      const one = copy();
      await one.schedule.sweep(before(2.5));
      expect((await now(w)).status).toBe('stopped');
      expect(await runsOf(w)).toHaveLength(0);

      await one.schedule.sweep(before(2));
      await settled(one);
      expect((await now(w)).status).toBe('running');
      await one.schedule.sweep(before(0.1));
      expect(lab.ran).toHaveLength(0);

      await one.schedule.sweep(NINE);
      await one.schedule.sweep(after(0.1));
      expect(lab.ran).toHaveLength(1);
      lab.finish();
      await one.schedule.sweep(after(1));
      expect(await runsOf(w)).toMatchObject([{ status: 'done', skipped: 0 }]);
      expect(
        (await jobs().findOneByOrFail({ workspaceId: w.id })).nextAt,
      ).toEqual(new Date('2027-01-13T08:00:00Z'));
      expect(told.every((n) => n.onlyIfThere)).toBe(true);
    });

    it('keeps it on for one that is close, booked or running', async () => {
      lab.on = true;
      const w = await workspace({
        status: 'running',
        generation: 1,
        lastUsedAt: before(40),
      });
      await job(w);
      const one = copy();
      await one.watch.look(before(2.8));
      expect((await now(w)).status).toBe('running');
      await one.schedule.sweep(before(2));
      await one.watch.look(before(1));
      await one.schedule.sweep(NINE);
      await one.watch.look(after(40));
      expect((await now(w)).status).toBe('running');
      lab.finish();
      await one.schedule.sweep(after(41));
      await workspaces().update({ id: w.id }, { lastUsedAt: after(41) });
      await one.watch.look(after(72));
      await one.lifecycle.idle();
      expect((await now(w)).status).toBe('stopped');
    });

    it('runs both of two that overlap, and holds it until the second ends', async () => {
      const w = await workspace();
      await job(w);
      await job(w, { name: 'Other' });
      const one = copy();
      await one.schedule.sweep(before(1));
      await settled(one);
      await one.schedule.sweep(NINE);
      expect(lab.starts).toBe(1);
      expect(lab.ran).toHaveLength(2);
      lab.folders.get(lab.ran[0])!.code = 0;
      await one.schedule.sweep(after(1));
      expect((await one.lifecycle.countUses(w.id)).jobs).toBe(1);
    });

    it('is not lost when it comes due while the Workspace goes off', async () => {
      lab.on = true;
      const w = await workspace({ status: 'stopping', generation: 1 });
      await job(w);
      const one = copy();
      await one.schedule.sweep(before(1));
      await settled(one);
      expect((await now(w)).status).toBe('running');
      await one.schedule.sweep(NINE);
      expect(lab.ran).toHaveLength(1);
    });

    it('runs late within its limit, and past it says so once and does not run', async () => {
      const w = await workspace();
      await job(w);
      const one = copy();
      lab.room = false;
      for (const minutes of [-2, 0, 5, 20]) {
        await one.schedule.sweep(after(minutes));
      }
      expect(await runsOf(w)).toMatchObject([
        { status: 'waiting', reason: 'no_room' },
      ]);
      await one.schedule.sweep(after(31));
      await one.schedule.sweep(after(32));
      expect(await runsOf(w)).toMatchObject([
        { status: 'missed', reason: 'no_room' },
      ]);
      expect(told).toHaveLength(1);
      lab.room = true;
      await one.schedule.sweep(after(33));
      expect(lab.ran).toHaveLength(0);
    });

    it('starts late when memory comes back in time', async () => {
      const w = await workspace();
      await job(w);
      const one = copy();
      lab.room = false;
      await one.schedule.sweep(before(1));
      lab.room = true;
      await one.schedule.sweep(after(10));
      await settled(one);
      await one.schedule.sweep(after(11));
      lab.finish();
      await one.schedule.sweep(after(12));
      expect(await runsOf(w)).toMatchObject([{ status: 'done', reason: null }]);
    });

    it('is booked once by two copies at the same moment', async () => {
      const w = await workspace();
      await job(w);
      const [a, b] = [copy(), copy()];
      await Promise.all([a, b].map((c) => c.schedule.sweep(before(1))));
      await Promise.all([a, b].map(settled));
      await Promise.all([a, b].map((c) => c.schedule.sweep(NINE)));
      await Promise.all([a, b].map((c) => c.schedule.sweep(after(0.1))));
      expect(await runsOf(w)).toHaveLength(1);
      expect(lab.ran).toHaveLength(1);
      expect(lab.starts).toBe(1);
    });

    it.each(['before', 'after'] as const)(
      'runs once when Flui is cut off just %s sending it',
      async (when) => {
        const w = await workspace();
        await job(w);
        const first = copy();
        await first.schedule.sweep(before(1));
        await settled(first);
        lab.failLaunch = when;
        await first.schedule.sweep(NINE);
        lab.failLaunch = null;

        const second = copy();
        await second.schedule.sweep(after(1));
        await second.schedule.sweep(after(2));
        lab.finish();
        await second.schedule.sweep(after(3));
        expect(lab.ran).toHaveLength(1);
        expect(await runsOf(w)).toMatchObject([{ status: 'done' }]);
      },
    );

    it('says it is not sure about one the Workspace went off with, and does not repeat it', async () => {
      const w = await workspace();
      await job(w);
      const one = copy();
      await one.schedule.sweep(before(1));
      await settled(one);
      await one.schedule.sweep(NINE);
      await one.lifecycle.stop(w.id);
      await one.lifecycle.idle();
      await one.schedule.sweep(after(1));
      await one.schedule.sweep(after(2));
      expect(await runsOf(w)).toMatchObject([
        { status: 'uncertain', reason: 'interrupted' },
      ]);
      expect(lab.ran).toHaveLength(1);
      expect(told.filter((n) => !n.onlyIfThere)).toHaveLength(1);
      expect((await now(w)).status).toBe('stopped');
    });

    it('after Flui was off runs only the last one, if still in time', async () => {
      const w = await workspace();
      await job(w, { cron: '0 * * * *', nextAt: NINE });
      const one = copy();
      await one.schedule.sweep(after(190));
      await settled(one);
      await one.schedule.sweep(after(191));
      expect(await runsOf(w)).toMatchObject([
        { dueAt: after(180), skipped: 3, status: 'running' },
      ]);
      expect(lab.ran).toHaveLength(1);
    });

    it('after Flui was off for too long says it was missed, and why', async () => {
      const w = await workspace();
      await job(w);
      const one = copy();
      await one.schedule.sweep(after(45));
      expect(await runsOf(w)).toMatchObject([{ status: 'missed' }]);
      expect(lab.starts).toBe(0);
    });

    it.each<
      [string, (w: WorkspaceEntity, j: WorkspaceJobEntity) => unknown, string]
    >([
      [
        'changed',
        (_, j) => jobs().update({ id: j.id }, { revision: j.revision + 1 }),
        'changed',
      ],
      [
        'turned off',
        (_, j) => jobs().update({ id: j.id }, { enabled: false }),
        'changed',
      ],
      [
        'paused',
        (w) => workspaces().update({ id: w.id }, { jobsPausedAt: new Date() }),
        'paused',
      ],
      ['no longer allowed', () => (allowed = false), 'access_lost'],
      [
        'held by whoever runs the installation',
        (w) => workspaces().update({ id: w.id }, { blockedAt: new Date() }),
        'blocked',
      ],
    ])(
      'does not run once %s while the Workspace starts',
      async (_n, act, reason) => {
        const w = await workspace();
        const j = await job(w);
        const one = copy();
        await one.schedule.sweep(before(1));
        await settled(one);
        await act(w, j);
        await one.schedule.sweep(NINE);
        expect(lab.ran).toHaveLength(0);
        expect((await runsOf(w))[0]).toMatchObject({
          status: 'cancelled',
          reason,
        });
      },
    );

    it('does not catch up what went by during a pause', async () => {
      const w = await workspace({ jobsPausedAt: new Date() });
      await job(w);
      const one = copy();
      await one.schedule.sweep(after(5));
      await workspaces().update({ id: w.id }, { jobsPausedAt: null });
      await one.schedule.sweep(after(6));
      expect(await runsOf(w)).toHaveLength(0);
      expect(lab.starts).toBe(0);
    });
  });
});
