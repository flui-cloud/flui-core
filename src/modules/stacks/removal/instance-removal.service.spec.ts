jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ForbiddenException } from '@nestjs/common';
import { STUCK_AFTER_MS } from '../core/instance-removal.core';
import {
  CODE,
  ID,
  RAW,
  RemovalWorld,
  SPACE,
  removalWorld,
  volume,
} from '../testing/removal-world';
import { TRY_ENDS_MS } from '../last-backup/last-backup.core';
import type { FinalBackupWait } from './removal-scope';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** What was there of the permanent application, and nothing else. */
const ONLY_THE_SHARED = {
  things: [
    'Namespace//p-shop',
    'Deployment/p-shop/auth',
    'PersistentVolume//pv-2',
  ],
  records: ['auth'],
  clients: [ID.shared],
  accounts: [ID.shared],
  images: [ID.shared],
  credentials: [ID.shared],
  runs: ['2'],
  applications: [ID.shared],
  endpoints: [],
  keys: ['k2'],
  grants: ['g2'],
  builds: ['b1 CANCELLED', 'b2 BUILDING'],
};

const asState = (world: RemovalWorld, set: object) =>
  Object.assign(world.rows.instances.rows[0], set);

describe('removing a temporary instance', () => {
  it('takes everything of it, and nothing of what it shared', async () => {
    const world = removalWorld();

    expect(await world.finish()).toMatchObject({
      state: 'removed',
      remains: [],
      lastError: null,
      removedAt: expect.any(Date),
    });
    expect(await world.whatIsLeft()).toEqual(ONLY_THE_SHARED);
  });

  describe.each([
    ['the running original', {}],
    [
      'a backup of the original',
      {
        backup: {
          artifactId: 'b1',
          destinationId: 'd1',
          takenAt: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
  ])('while its data is still coming from %s', (_, from) => {
    const run = {
      id: 'r1',
      kind: 'copy',
      place: 'p-shop',
      state: 'running',
      ...from,
    };
    const of = (kind: string, name: string, namespace = 'p-shop') => ({
      kind,
      metadata: {
        name,
        namespace,
        labels: { 'flui.cloud/instance-data': 'r1' },
      },
    });
    const copying = () => {
      const world = removalWorld();
      asState(world, { data: { runs: [run] } });
      world.outside.things.push(
        of('Job', 'flui-copy-r1'),
        of('Secret', 'flui-copy-r1'),
        of('NetworkPolicy', 'flui-copy-r1', SPACE),
      );
      return world;
    };

    it('stops that too, wherever it was cut short', async () => {
      const whole = copying();
      await whole.finish();
      const { things } = await whole.whatIsLeft();
      expect(things).toEqual(ONLY_THE_SHARED.things);

      for (let at = 0; at < whole.used(); at++) {
        const world = copying();
        world.dieAt(at);
        await world.finish().catch(() => undefined);
        await world.settle();
        await world.restart();
        expect([at, (await world.finish()).state]).toEqual([at, 'removed']);
        expect(await world.whatIsLeft()).toEqual(ONLY_THE_SHARED);
      }
    });

    it('waits until the last of it stopped', async () => {
      const busy = copying();
      busy.outside.things.push(of('Pod', 'flui-copy-r1-abc'));
      await busy.service.advance(ID.instance);
      expect(busy.rows.instances.rows[0].remains[0]).toMatchObject({
        kind: 'copy of data',
      });
      expect(busy.rows.instances.rows[0].state).toBe('removing');
    });
  });

  it('takes the jobs that worked on its data first, which keep its volumes also once they are over', async () => {
    const world = removalWorld();
    const [app] = world.rows.applications.rows.filter((a) => a.stackInstanceId);
    const labels = { 'flui.cloud/instance-data': 'r9' };
    const name = 'flui-restore-r9';
    world.outside.things.push(
      {
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: 'data-db-0',
          namespace: SPACE,
          labels: { 'flui-app-id': app.id },
        },
      },
      { kind: 'Job', metadata: { name, namespace: SPACE, labels } },
      {
        kind: 'Pod',
        metadata: { name: `${name}-abc`, namespace: SPACE, labels },
        spec: { has: ['data-db-0'], startedBy: name },
      },
      // Of the original, whatever name it has.
      { kind: 'Job', metadata: { name, namespace: 'p-shop', labels } },
    );
    expect((await world.finish()).state).toBe('removed');
    const { things } = await world.whatIsLeft();
    expect(things).toEqual([...ONLY_THE_SHARED.things, `Job/p-shop/${name}`]);
  });

  it('waits until the original runs again when it was stopped for its copy, though all of that is over', async () => {
    const at = new Date().toISOString();
    const world = removalWorld();
    const stop = { state: 'over', at, until: at, apps: [], workloads: [] };
    asState(world, { data: { runs: [], real: { stop } } });
    world.outside.isOriginalStopped = true;
    await world.service.advance(ID.instance);
    const [row] = world.rows.instances.rows;
    expect(row.state).toBe('removing');
    expect(row.remains[0]).toMatchObject({ kind: 'copy of data' });
    world.outside.isOriginalStopped = false;
    expect((await world.finish()).state).toBe('removed');
    // What was held back on the original may begin again.
    const { data } = world.rows.instances.rows[0];
    expect(data.real.stop.endedAt).toEqual(expect.any(String));
  });

  it('only ever lets its own installs go along', async () => {
    const world = removalWorld();
    await world.finish();
    expect(world.outside.allowed.length).toBeGreaterThan(0);
    for (const allowed of world.outside.allowed) {
      expect(allowed).toEqual([ID.dbInstall]);
    }
  });

  it('leaves a run that also builds a permanent application', async () => {
    const world = removalWorld();
    world.rows.builds.rows[1].externalRunId = '1';
    expect((await world.finish()).state).toBe('removed');
    expect(world.outside.runs.has('1')).toBe(true);
    expect((await world.whatIsLeft()).builds).toEqual([
      'b1 CANCELLED',
      'b2 BUILDING',
    ]);
  });

  it('asks the database to go only once nothing uses it', async () => {
    const world = removalWorld();
    await world.service.advance(ID.instance);
    const status = (id: string) =>
      world.rows.applications.rows.find((a) => a.id === id)!.status;
    expect([status(ID.web), status(ID.db)]).toEqual(['deleting', 'running']);
  });

  it('ends the same wherever it was cut short', async () => {
    const whole = removalWorld();
    await whole.finish();
    const asked = whole.used();
    expect(asked).toBeGreaterThan(40);

    for (let at = 0; at < asked; at++) {
      const world = removalWorld();
      world.dieAt(at);
      await world.finish().catch(() => undefined);
      await world.settle();
      await world.restart();
      const instance = await world.finish();
      expect([at, instance.state]).toEqual([at, 'removed']);
      expect(await world.whatIsLeft()).toEqual(ONLY_THE_SHARED);
    }
  });

  it('lets two at once do no more than one', async () => {
    const world = removalWorld();
    const both = await Promise.all([
      world.service.advance(ID.instance),
      world.service.advance(ID.instance),
    ]);
    expect(both.map((o) => o.again)).toEqual([true, true]);
    expect(world.outside.allowed).toHaveLength(1);
    expect((await world.finish()).state).toBe('removed');
  });

  it('does not begin one nobody asked for', async () => {
    const world = removalWorld();
    asState(world, { state: 'ready' });
    const before = await world.whatIsLeft();
    expect(await world.service.advance(ID.instance)).toEqual({
      state: 'ready',
      again: false,
    });
    expect(await world.whatIsLeft()).toEqual(before);
  });
});

describe('a cluster that does not answer', () => {
  it('keeps the instance leaving, with everything still on it, and goes on when it is back', async () => {
    const world = removalWorld();
    world.outside.down.add('cluster');

    const waiting = await world.finish(4);
    expect(waiting).toMatchObject({
      state: 'removing',
      lastError: expect.stringContaining('prod'),
    });
    expect(JSON.stringify(waiting)).not.toContain(RAW);
    expect(world.outside.things).toHaveLength(7);
    expect(world.outside.records).toHaveLength(2);

    world.outside.down.clear();
    expect((await world.finish()).state).toBe('removed');
    expect(await world.whatIsLeft()).toEqual(ONLY_THE_SHARED);
  });

  it('is never blocked for being away, however long', async () => {
    const world = removalWorld();
    world.outside.down.add('cluster');
    asState(world, {
      remains: [{ kind: 'space', name: SPACE, since: ago(STUCK_AFTER_MS * 9) }],
    });
    expect((await world.finish(3)).state).toBe('removing');
  });

  it('is not taken for empty when it answers only in part', async () => {
    const world = removalWorld();
    await world.service.advance(ID.instance);
    await world.settle();
    await world.service.advance(ID.instance);
    await world.settle();
    const { things } = world.outside;
    let asked = 0;
    // It answers about the space, then stops.
    Object.defineProperty(world.outside, 'things', {
      configurable: true,
      get: () => {
        if (++asked > 4) throw new Error('connection reset');
        return things;
      },
    });
    const { state } = await world.service.advance(ID.instance);
    expect(state).toBe('removing');
    Object.defineProperty(world.outside, 'things', {
      configurable: true,
      writable: true,
      value: things,
    });
    expect((await world.finish()).state).toBe('removed');
  });
});

describe('what does not go', () => {
  it('blocks the removal after a while, says what and where, and is tried again', async () => {
    const world = removalWorld();
    world.outside.stuck.add('Namespace');
    const first = await world.finish(4);
    expect(first).toMatchObject({
      state: 'removing',
      remains: [{ kind: 'space', name: SPACE, where: 'prod' }],
    });

    world.rows.instances.rows[0].remains[0].since = ago(STUCK_AFTER_MS);
    await world.service.advance(ID.instance);
    expect(await world.instance()).toMatchObject({
      state: 'removal_blocked',
      lastError: expect.stringContaining(SPACE),
    });

    world.outside.stuck.clear();
    await world.settle();
    expect((await world.finish()).state).toBe('removed');
  });

  it('is said without the words of the cluster when its own removal fails', async () => {
    const world = removalWorld();
    world.deploys.deleteApplication = async () => ({ errorMessage: RAW });
    const why = async (passes: number) =>
      (await world.finish(passes)).remains.find((r) => r.kind === 'application')
        ?.reason;
    expect(await why(3)).toMatch(/stopped before it was finished/);
    world.deploys.deleteApplication = async () => {
      throw new Error(RAW);
    };
    expect(await why(1)).toMatch(/did not answer as expected/);
    expect(JSON.stringify(await world.instance())).not.toContain(RAW);
  });

  it.each(['identity', 'messages', 'images', 'github', 'dns'] as const)(
    'is listed when %s refuses, and the removal ends once it answers',
    async (what) => {
      const world = removalWorld();
      world.outside.down.add(what);
      const waiting = await world.finish(6);
      expect(waiting.state).toBe('removing');
      expect(waiting.remains.length).toBeGreaterThan(0);
      expect(waiting.remains[0].reason).toMatch(/did not (answer|confirm)/);
      expect(JSON.stringify(waiting)).not.toContain(RAW);

      world.outside.down.clear();
      expect((await world.finish()).state).toBe('removed');
      expect(await world.whatIsLeft()).toEqual(ONLY_THE_SHARED);
    },
  );

  it('finds a DNS record again after its application has gone without it', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    expect((await world.finish()).state).toBe('removed');
    expect(world.outside.records.map((r) => r.name)).toEqual(['auth']);
  });

  it('lists a DNS record that leads here and is not marked as made by Flui', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    world.outside.records = [world.record(`web-${CODE}`, { labels: {} })];
    const left = await world.finish(4);
    expect(left.remains).toEqual([
      expect.objectContaining({
        kind: 'DNS record',
        name: `web-${CODE}.shop.example`,
        where: 'shop.example',
      }),
    ]);
    expect(world.outside.records).toHaveLength(1);
  });

  it('lists a volume whose storage keeps it, and never deletes it', async () => {
    const world = removalWorld();
    world.outside.things.push(volume('pv-kept', SPACE, 'Retain') as never);
    const left = await world.finish(5);
    expect(left.state).toBe('removing');
    expect(left.remains).toEqual([
      expect.objectContaining({
        kind: 'volume',
        name: expect.stringContaining('pv-kept'),
      }),
    ]);
  });
});

describe('what cannot be shown to be its own', () => {
  it('leaves a space of the same name that is not marked as its', async () => {
    const world = removalWorld();
    world.outside.things[0].metadata.labels = {};
    expect(await world.finish(4)).toMatchObject({
      state: 'removal_blocked',
      remains: [{ kind: 'space', name: SPACE, notOurs: true }],
    });
    expect(world.outside.things[0].metadata).not.toHaveProperty(
      'deletionTimestamp',
    );
  });

  it('leaves a space where something else runs', async () => {
    const world = removalWorld();
    Object.assign(world.rows.applications.rows[2], { k8sNamespace: SPACE });
    expect(await world.finish(4)).toMatchObject({
      state: 'removal_blocked',
      remains: [{ kind: 'space', notOurs: true }],
    });
  });

  it('never takes the space of a project, whatever its row says', async () => {
    const world = removalWorld();
    asState(world, { namespace: 'p-shop' });
    for (const app of world.rows.applications.rows.slice(0, 2)) {
      app.k8sNamespace = 'p-shop';
    }
    world.rows.endpoints.rows[0].k8sNamespace = 'p-shop';
    // Nothing permanent runs in it now: only its name says whose it is.
    world.rows.applications.rows[2].deletedAt = new Date();
    world.outside.things[1].metadata.labels = {
      'flui.cloud/instance': ID.instance,
    };
    expect((await world.finish(4)).state).toBe('removal_blocked');
    expect(world.outside.things.map((t) => t.metadata.name)).toContain(
      'p-shop',
    );
  });

  it('leaves an application that runs outside its space, and the space with it', async () => {
    const world = removalWorld();
    Object.assign(world.rows.applications.rows[0], { k8sNamespace: 'p-shop' });
    const left = await world.finish(5);
    expect(left.state).toBe('removal_blocked');
    expect(left.remains).toContainEqual(
      expect.objectContaining({
        kind: 'application',
        name: 'web',
        notOurs: true,
      }),
    );
    expect(world.rows.applications.rows[0].status).toBe('running');
    expect(world.outside.things[0].metadata).not.toHaveProperty(
      'deletionTimestamp',
    );
  });

  it('leaves an install that also holds a permanent application', async () => {
    const world = removalWorld();
    world.rows.installs.rows[0].applicationIds.push(ID.shared);
    const left = await world.finish(5);
    expect(left.state).toBe('removal_blocked');
    expect(left.remains).toContainEqual(
      expect.objectContaining({ kind: 'install', name: 'db', notOurs: true }),
    );
    expect(world.rows.installs.rows[0].status).toBe('RUNNING');
  });
});

describe('a cluster that is gone', () => {
  it.each([
    ['deleted', { status: 'deleted', deletedAt: new Date() }],
    ['given up for lost', { status: 'lost' }],
  ])(
    'ends the removal when it was %s, saying what nobody could check',
    async (_how, cluster) => {
      const world = removalWorld();
      Object.assign(world.rows.clusters.rows[0], cluster);
      world.outside.down.add('cluster');
      expect(await world.finish()).toMatchObject({
        state: 'removed',
        lastError: expect.stringContaining('nobody could check'),
      });
      expect(world.outside.records.map((r) => r.name)).toEqual(['auth']);
      expect([...world.outside.clients]).toEqual([ID.shared]);
    },
  );

  it('waits while it is being deleted, and touches nothing', async () => {
    const world = removalWorld();
    world.rows.clusters.rows[0].status = 'deleting';
    const before = await world.whatIsLeft();
    expect((await world.finish(2)).state).toBe('removing');
    expect(await world.whatIsLeft()).toEqual(before);
  });

  it('is what asks the instances still wanted on it to go', async () => {
    const world = removalWorld();
    asState(world, { state: 'ready' });
    await world.service.due();
    expect((await world.instance()).state).toBe('ready');
    world.rows.clusters.rows[0].status = 'deleting';
    await world.service.due();
    expect((await world.instance()).state).toBe('ready');
    world.rows.clusters.rows[0].status = 'deleted';
    await world.service.due();
    expect((await world.instance()).state).toBe('removing');
  });
});

describe('giving up on a removal', () => {
  const admin = { userId: 'u1', isAdmin: true } as never;

  it('is only for an administrator, and only once it is blocked', async () => {
    const world = removalWorld();
    await expect(
      world.service.abandon(ID.instance, { userId: 'u2' } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      world.service.abandon(ID.instance, admin),
    ).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_NOT_BLOCKED' },
    });
  });

  it('keeps what is left on record, and closes once nothing is', async () => {
    const world = removalWorld();
    world.outside.stuck.add('Namespace');
    await world.finish(4);
    world.rows.instances.rows[0].remains[0].since = ago(STUCK_AFTER_MS);
    await world.service.advance(ID.instance);

    const abandoned = await world.service.abandon(ID.instance, admin);
    expect(abandoned).toMatchObject({
      state: 'abandoned',
      remains: [{ kind: 'space' }],
    });
    expect(await world.finish(2)).toMatchObject({
      state: 'abandoned',
      remains: [{ kind: 'space' }],
    });

    world.outside.stuck.clear();
    await world.settle();
    expect((await world.finish()).state).toBe('removed');
  });
});

describe('a last backup', () => {
  const waitingFor = (wait: FinalBackupWait | null) => {
    const said = { wait };
    return {
      said,
      world: removalWorld({
        finalBackup: { advance: async () => said.wait },
      }),
    };
  };

  it('holds everything until it says it is done', async () => {
    const reason = 'The last backup of "db" is being made.';
    const { said, world } = waitingFor({ reason, blocked: false });
    const before = await world.whatIsLeft();
    expect(await world.finish(2)).toMatchObject({
      state: 'removing',
      remains: [{ kind: 'last backup', reason }],
    });
    expect(await world.whatIsLeft()).toEqual(before);
    said.wait = null;
    const gone = await world.finish();
    expect(gone.state).toBe('removed');
    expect(gone.remains.map((r) => r.kind)).not.toContain('last backup');
  });

  it('that nothing answers about is tried on, and is blocked once that lasts', async () => {
    const world = removalWorld({
      finalBackup: {
        advance: async () => {
          throw new Error(RAW);
        },
      },
    });
    const before = await world.whatIsLeft();
    const waiting = await world.finish(2);
    expect(waiting.state).toBe('removing');
    expect(waiting.lastError).toContain('keeps trying');
    expect(waiting.lastError).not.toContain(RAW);
    world.rows.instances.rows[0].cleaningSince = new Date(
      Date.now() - TRY_ENDS_MS - 1,
    );
    expect((await world.finish(2)).state).toBe('removal_blocked');
    expect(await world.whatIsLeft()).toEqual(before);
  });

  it('that goes on after all is no longer blocked', async () => {
    const { said, world } = waitingFor({ reason: 'No answer.', blocked: true });
    expect((await world.finish(2)).state).toBe('removal_blocked');
    const reason = 'The last backup of "db" is being made.';
    said.wait = { reason, blocked: false };
    expect(await world.finish(2)).toMatchObject({
      state: 'removing',
      lastError: reason,
    });
  });

  it('that cannot be made blocks it, with the reason, and takes nothing away', async () => {
    const reason = 'The last backup of "db" could not be made after 3 tries.';
    const { said, world } = waitingFor({ reason, blocked: true });
    const before = await world.whatIsLeft();
    const blocked = await world.finish(3);
    expect(blocked.state).toBe('removal_blocked');
    expect(blocked.lastError).toContain(reason);
    expect(blocked.lastError).toContain('without a last backup');
    expect(await world.whatIsLeft()).toEqual(before);
    said.wait = null;
    expect((await world.finish()).state).toBe('removed');
  });
});
