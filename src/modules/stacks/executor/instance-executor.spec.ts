jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { LOST_OPERATION_MESSAGE } from '../../applications/utils/lost-operations.core';
import { OperationStep } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { CannotGoOnError } from './executor-errors';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../testing/executor-world';
import { SECRETS } from '../testing/stack-copy-world';

const USER = { userId: REQUESTER } as never;
const NAMES = ['api', 'api-db', 'umami-db', 'umami-umami'];

const summary = (w: ExecutorWorld) => ({
  state: w.instance.state,
  apps: w
    .own()
    .map((a) => [a.componentName, a.slug, a.status, a.imageRef])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  installs: w.tables.installs
    .filter((i) => i.stackInstanceId)
    .map((i) => [i.slug, i.status, i.applicationIds.length])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  attached: w.tables.attached.length,
  jobs: w.tables.jobs.map((j) => [j.resourceName, j.enabled]),
});

describe('making a temporary instance', () => {
  let w: ExecutorWorld;
  beforeEach(async () => {
    w = await executorWorld();
  });

  it('goes from the request to ready, with databases before what reads them', async () => {
    expect(await w.drive()).toBe(S.READY);
    const { apps, installs, attached, jobs } = summary(w);
    expect(apps.map(([name]) => name)).toEqual(NAMES);
    expect(apps.every(([, , status]) => status === 'running')).toBe(true);
    expect(installs.map(([, status]) => status)).toEqual([
      'RUNNING',
      'RUNNING',
    ]);
    expect(attached).toBe(2);
    expect(jobs).toEqual([
      ['shop-api-k3x9ab-nightly', true],
      ['api-c0d3x1-nightly', false],
    ]);
    expect(w.released).toHaveLength(4);
    const at = (name: string) => w.released.indexOf(name);
    expect(at('api-db')).toBeLessThan(at('api'));
    expect(at('umami-db')).toBeLessThan(at('umami-umami'));
    expect(at('umami-umami')).toBeLessThan(at('api'));
    expect(w.finished).toHaveLength(2);
    // What the after-install steps of the catalog find their part by.
    expect(w.appOf('umami-umami').metadata).toMatchObject({
      composedComponent: 'umami',
      catalogInstallId: w.finished.find((i) =>
        w.tables.installs.some(
          (row) => row.id === i && row.applicationIds.length === 2,
        ),
      ),
    });
    // The source has none of it.
    expect(w.api.status).toBe('running');
    expect(w.tables.installs).toHaveLength(4);
  });

  it('makes the space before anything runs in it, open only to what the stack shares', async () => {
    await w.executor.advance(INSTANCE);
    expect(w.calls.indexOf('space.prepare')).toBeLessThan(
      w.calls.indexOf('deploys.setDesiredImage'),
    );
    expect(w.spaces).toEqual([
      {
        shared: [{ namespace: 'p-shop', service: 'mailhog-m1n2b3-svc' }],
        untrusted: false,
      },
    ]);
  });

  it('closes the network when it takes a key of the source along', async () => {
    w = await executorWorld({
      answers: { api: { STRIPE_KEY: { use: 'source' } } },
    });
    await w.executor.advance(INSTANCE);
    expect(w.spaces).toMatchObject([{ untrusted: true }]);
  });

  it('ends the same wherever its worker dies, with one of everything', async () => {
    await w.drive();
    const whole = summary(w);
    const places = w.life.calls;
    expect(places).toBeGreaterThan(80);
    for (let dieAt = 1; dieAt <= places; dieAt++) {
      const one = await executorWorld();
      one.life.dieAt = dieAt;
      await one.drive().catch(() => undefined);
      const ids = new Map(one.own().map((a) => [a.componentName, a.id]));
      const env = JSON.stringify(one.own().map((a) => a.env));
      const died = one.life.dead;
      one.revive();
      expect([dieAt, await one.drive()]).toEqual([dieAt, S.READY]);
      expect([dieAt, summary(one)]).toEqual([dieAt, whole]);
      // Rows once written keep their ids and the secrets drawn for them.
      if (died && ids.size) {
        for (const a of one.own()) {
          expect(ids.get(a.componentName)).toBe(a.id);
        }
        expect(JSON.stringify(one.own().map((a) => a.env))).toBe(env);
      }
      expect(one.attemptsOf()).toMatchObject([{ status: 'COMPLETED' }]);
      expect(one.ops.rows.filter((o) => !o.completedAt)).toEqual([]);
    }
  }, 120_000);

  it('does the work once when two workers have it', async () => {
    const both = await Promise.all([
      w.executor.advance(INSTANCE),
      w.executor.advance(INSTANCE),
    ]);
    expect(both.map((o) => o.againInMs)).toContain(null);
    expect(w.own()).toHaveLength(4);
    expect(new Set(w.released).size).toBe(w.released.length);
    expect(await w.drive()).toBe(S.READY);
    expect(w.released).toHaveLength(4);
  });

  it('says which component did not start and why, and can be tried again', async () => {
    await w.executor.advance(INSTANCE);
    w.failRelease('umami-db', 'the image was not found', null);
    expect(await w.executor.advance(INSTANCE)).toEqual({
      state: S.FAILED,
      againInMs: null,
    });
    expect(w.instance.lastError).toMatch(/^"umami-db": It did not start\./);
    expect(w.attemptsOf()).toMatchObject([
      { status: 'FAILED', operationType: 'create_stack_instance' },
    ]);
    const ids = w.own().map((a) => a.id);

    await w.service.retry(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(w.own().map((a) => a.id)).toEqual(ids);
    expect(w.attemptsOf()).toHaveLength(2);
  });

  it('waits for a cluster that does not answer, and gives up in the end', async () => {
    w.life.silent = true;
    expect(await w.executor.advance(INSTANCE)).toEqual({
      state: S.PREPARING,
      againInMs: 30_000,
    });
    expect(w.released).toEqual([]);
    const [attempt] = w.attemptsOf();
    expect(attempt.metadata.trouble).toContain('did not answer');

    w.life.silent = false;
    await w.executor.advance(INSTANCE);
    expect(w.attemptsOf()[0].metadata.trouble).toBeNull();

    w = await executorWorld();
    w.life.silent = true;
    await w.executor.advance(INSTANCE);
    w.attemptsOf()[0].metadata.troubleSince = new Date(0).toISOString();
    await w.executor.advance(INSTANCE);
    expect(w.instance).toMatchObject({
      state: S.FAILED,
      lastError: expect.stringContaining('stopped trying'),
    });
  });

  it('releases again on the same rows what the queue lost', async () => {
    await w.executor.advance(INSTANCE);
    const db = w.appOf('api-db').id;
    w.failRelease('api-db', LOST_OPERATION_MESSAGE);
    expect(await w.drive()).toBe(S.READY);
    expect(w.released.filter((n) => n === 'api-db')).toHaveLength(2);
    expect(w.appOf('api-db').id).toBe(db);
  });

  it('waits for the room a member is waiting for, and is not ready before', async () => {
    await w.executor.advance(INSTANCE);
    w.settleReleases();
    w.appOf('api-db').status = 'waiting_for_room' as never;
    for (let i = 0; i < 4; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    expect(w.instance.state).toBe(S.PREPARING);
    expect(w.released).not.toContain('api');
    expect(w.attemptsOf()[0].metadata.waitingFor).toEqual(['postgres', 'api']);
    w.appOf('api-db').status = 'running' as never;
    expect(await w.drive()).toBe(S.READY);
  });

  it('is not ready while its disk limit does not hold or its addresses are not up', async () => {
    w.disk.hold = async () => 'the server did not confirm the limit';
    for (let i = 0; i < 5; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    expect(w.instance.state).toBe(S.PREPARING);
    expect(w.attemptsOf()[0].metadata.trouble).toContain('disk limit');
    w.disk.hold = async () => null;
    w.addresses.publish = async () => 'its addresses';
    await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.PREPARING);
    expect(w.attemptsOf()[0].metadata.waitingFor).toEqual(['its addresses']);
    w.addresses.publish = async () => null;
    expect(await w.drive()).toBe(S.READY);
  });

  it('gives the last steps of the catalog the address of the copy, not of the source', async () => {
    await w.drive();
    const web = w.appOf('umami-umami').id;
    expect(w.finishedAt).toContainEqual({
      [web]: 'stats-c0d3x1.preview.example.org',
    });
    expect(JSON.stringify(w.finishedAt)).not.toContain('stats.example.com');
  });

  it('says that its addresses cannot be protected before it starts anything', async () => {
    w.addresses.reserve = async () => {
      throw new CannotGoOnError('There is no sign-in there.', 'api');
    };
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.released).toEqual([]);
    expect(w.instance.lastError).toContain('There is no sign-in there.');
  });

  it('does not go on where nobody worked for so long that its room is gone', async () => {
    await w.executor.advance(INSTANCE);
    w.instance.lockExpiresAt = new Date(Date.now() - 31 * 60_000);
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.FAILED);
    await w.service.retry(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
  });

  it('writes no secret where people read', async () => {
    await w.drive();
    const written = JSON.stringify([w.ops.rows, w.instance.lastError]);
    for (const secret of [...Object.values(SECRETS), 'sk_test_of_the_copy']) {
      expect(written).not.toContain(secret);
    }
  });
});

describe('a release that may have changed the data', () => {
  let w: ExecutorWorld;
  const ran = (w: ExecutorWorld, name: string) => {
    const app = w.appOf(name);
    w.pods.set(app.id, [
      {
        spec: { containers: [{ name: 'main', image: app.imageRef }] },
        status: { containerStatuses: [{ name: 'main', restartCount: 2 }] },
      },
    ]);
  };
  const toApi = async (w: ExecutorWorld) => {
    while (!w.released.includes('api')) {
      await w.executor.advance(INSTANCE);
      if (!w.released.includes('api')) w.settleReleases();
    }
  };
  beforeEach(async () => {
    w = await executorWorld();
    await toApi(w);
  });

  it('stops the component and starts it again only once a person says the data is good', async () => {
    ran(w, 'api');
    w.failRelease('api', 'migration 7 failed');
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain('"api"');
    expect(w.instance.lastError).toContain('is not running');
    expect(w.appOf('api')).toMatchObject({ status: 'stopped', replicas: 0 });

    const { projectId } = w.instance;
    const commit = {
      component: 'api',
      from: 'artifact' as const,
      ref: w.digest('d'),
    };
    await expect(
      w.service.update(USER, projectId, INSTANCE, [commit]),
    ).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_DATA_UNCERTAIN' },
    });
    await expect(w.service.retry(USER, projectId, INSTANCE)).rejects.toThrow();
    expect((await w.executor.advance(INSTANCE)).againInMs).toBeNull();
    const before = w.released.length;

    // The database writes with a clock of its own, a moment later.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w.service.retry(USER, projectId, INSTANCE, { dataChecked: true });
    expect(await w.drive()).toBe(S.READY);
    expect(w.released.slice(before)).toEqual(['api']);
    expect(w.appOf('api').replicas).toBe(2);
  });

  it('can go on with another version, never with the one that failed, once a person says so', async () => {
    ran(w, 'api');
    w.failRelease('api', 'migration 7 failed');
    await w.executor.advance(INSTANCE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { projectId } = w.instance;
    const fixed = {
      component: 'api',
      from: 'artifact' as const,
      ref: w.digest('d'),
    };
    const { generation } = w.instance;
    await expect(
      w.service.update(USER, projectId, INSTANCE, [fixed], {
        checkedAt: generation - 1,
      }),
    ).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_DATA_UNCERTAIN' },
    });
    const checked = { checkedAt: generation };
    w.admission.room = false;
    await expect(
      w.service.update(USER, projectId, INSTANCE, [fixed], checked),
    ).rejects.toThrow('no room');
    w.admission.room = true;
    await w.service.update(USER, projectId, INSTANCE, [fixed], checked);
    // The attempt that failed is not the one for what is asked now.
    const view = await w.service.get(USER, projectId, INSTANCE);
    expect(view.attempt).toBeNull();
    const before = w.released.length;
    expect(await w.drive()).toBe(S.READY);
    expect(w.released.slice(before)).toEqual(['api']);
    expect(w.appOf('api')).toMatchObject({
      replicas: 2,
      imageRef: expect.stringContaining(w.digest('d')),
    });
  });

  it('is found out even when a newer version was asked for meanwhile', async () => {
    ran(w, 'api');
    await w.service.update(USER, w.instance.projectId, INSTANCE, [
      { component: 'api', from: 'artifact', ref: w.digest('d') },
    ]);
    // The one going has to end first: two versions never meet on the same data.
    await w.executor.advance(INSTANCE);
    expect(w.released.filter((n) => n === 'api')).toHaveLength(1);
    w.failRelease('api');
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    expect(w.released.filter((n) => n === 'api')).toHaveLength(1);
  });

  it('is certain when its container never started', async () => {
    const app = w.appOf('api');
    w.pods.set(app.id, [
      {
        spec: { containers: [{ name: 'main', image: app.imageRef }] },
        status: {
          containerStatuses: [
            { name: 'main', restartCount: 0, state: { waiting: {} } },
          ],
        },
      },
    ]);
    w.failRelease('api', 'the image cannot be pulled');
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.FAILED);
    expect(w.instance.lastError).toBe(
      '"api": It did not start. Its releases have the details. No value was given for WEBHOOK_TOKEN.',
    );
  });

  it('is not certain when nothing can be found of it, and waits when the cluster is silent', async () => {
    w.failRelease('api', 'timed out', OperationStep.APP_DEPLOY_WAIT_READY);
    w.life.silent = true;
    expect(await w.executor.advance(INSTANCE)).toEqual({
      state: S.PREPARING,
      againInMs: 30_000,
    });
    w.life.silent = false;
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
  });

  it('finishes what it was doing when its worker dies halfway', async () => {
    for (let dieAt = 1; dieAt <= 24; dieAt++) {
      const one = await executorWorld();
      await toApi(one);
      ran(one, 'api');
      one.failRelease('api');
      one.life.dieAt = one.life.calls + dieAt;
      await one.executor.advance(INSTANCE).catch(() => undefined);
      one.revive();
      expect([dieAt, await one.drive()]).toEqual([dieAt, S.NEEDS_CHECK]);
      expect(one.appOf('api').replicas).toBe(0);
      expect(one.released.filter((n) => n === 'api')).toHaveLength(1);
    }
  });
});

describe('updating a temporary instance', () => {
  let w: ExecutorWorld;
  const artifact = (letter: string) => [
    { component: 'api', from: 'artifact' as const, ref: w.digest(letter) },
  ];
  const ask = (letter: string) =>
    w.service.update(USER, w.instance.projectId, INSTANCE, artifact(letter));
  beforeEach(async () => {
    w = await executorWorld();
    await w.drive();
    w.released.length = 0;
  });

  it('releases only what changed', async () => {
    const env = JSON.stringify(w.appOf('api').env);
    await ask('d');
    expect(w.instance).toMatchObject({ state: S.PREPARING, generation: 2 });
    expect(await w.drive()).toBe(S.READY);
    expect(w.released).toEqual(['api']);
    expect(w.appOf('api').imageRef).toContain(w.digest('d'));
    expect(JSON.stringify(w.appOf('api').env)).toBe(env);
    expect(w.attemptsOf()).toMatchObject([
      { operationType: 'create_stack_instance', status: 'COMPLETED' },
      { operationType: 'update_stack_instance', status: 'COMPLETED' },
    ]);
  });

  it('takes a copy of an image on the registry of Flui, though the releases are on another', async () => {
    const host = 'registry.example.test';
    const digest = `sha256:${'e'.repeat(64)}`;
    const from = `${w.api.id}-previews`;
    expect(w.appOf('api').imageRegistryHost).toBeFalsy();
    await ask('d');
    w.instance.versions = w.instance.versions.map((v) => ({
      ...v,
      image: { ref: `${host}/apps/${from}:9@${digest}`, digest },
    }));
    expect(await w.drive()).toBe(S.READY);
    const own = w.appOf('api');
    expect(own.imageRef).toBe(`${host}/apps/${own.id}:9@${digest}`);
    expect(own.imageRegistryHost).toBe(host);
    expect(w.copied).toContainEqual({ from, to: own.id, digest, tag: '9' });
  });

  it('ends at the last version asked for, whatever was going', async () => {
    await ask('d');
    await w.executor.advance(INSTANCE);
    await ask('e');
    await ask('f');
    expect(await w.drive()).toBe(S.READY);
    expect(w.appOf('api').imageRef).toContain(w.digest('f'));
    expect(w.released).toEqual(['api', 'api']);
    expect(w.attemptsOf().map((o) => o.status)).toEqual([
      'COMPLETED',
      'CANCELLED',
      'COMPLETED',
    ]);
  });

  it('starts over at once when it was overtaken in the middle of a look', async () => {
    await ask('d');
    const { hold } = w.disk;
    w.disk.hold = async () => {
      w.disk.hold = hold;
      await ask('e');
      return null;
    };
    await w.executor.advance(INSTANCE);
    w.settleReleases();
    expect(await w.executor.advance(INSTANCE)).toEqual({
      state: S.PREPARING,
      againInMs: 0,
    });
    expect(w.instance.state).toBe(S.PREPARING);
    expect(await w.drive()).toBe(S.READY);
    expect(w.appOf('api').imageRef).toContain(w.digest('e'));
  });

  it('refuses a version its cluster cannot run, before anything changes', async () => {
    const asked: unknown[] = [];
    w.place.imagesFor = async (_s, { components, destination }, by) => {
      asked.push(
        components.map((c) => c.source.label),
        destination,
        by,
      );
      return {
        refused: [{ component: 'api', field: 'image', reason: 'Arm only.' }],
        noted: [],
      };
    };
    await expect(ask('d')).rejects.toThrow('Arm only.');
    expect(asked).toEqual([
      ['api'],
      { clusterId: w.instance.clusterId },
      w.instance.requestedBy,
    ]);
    expect(w.instance.generation).toBe(1);
  });

  it('refuses what is not built and what comes from the catalog', async () => {
    const { projectId } = w.instance;
    const update = (component: string, from: 'branch', ref: string) =>
      w.service.update(USER, projectId, INSTANCE, [{ component, from, ref }]);
    await expect(update('api', 'branch', 'feature')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_NOT_BUILT' },
    });
    await expect(update('postgres', 'branch', 'main')).rejects.toThrow(
      'comes from the catalog',
    );
    expect(w.instance.generation).toBe(1);
  });

  it('takes the newest build of a branch, and keeps it when the branch moves', async () => {
    const build = (letter: string) => ({
      id: letter,
      applicationId: w.api.id,
      status: 'COMPLETED',
      branch: 'feature',
      commitSha: letter.repeat(40),
      imageRef: `ghcr.io/acme/shop:${letter}`,
      imageDigest: w.digest(letter),
      createdAt: new Date(),
    });
    w.tables.builds.push(build('d') as never);
    await w.service.update(USER, w.instance.projectId, INSTANCE, [
      {
        component: 'api',
        from: 'branch',
        ref: 'feature',
        image: { ref: 'ghcr.io/evil/x:1', digest: w.digest('9') },
      },
    ]);
    w.tables.builds.unshift(build('e') as never);
    expect(await w.drive()).toBe(S.READY);
    expect(w.appOf('api').imageRef).toContain(w.digest('d'));
    expect(w.appOf('api').sourceConfig).toMatchObject({ branch: 'feature' });
  });
});

describe('leaving', () => {
  let w: ExecutorWorld;
  beforeEach(async () => {
    w = await executorWorld();
  });
  const { drive } = {
    drive: async (w: ExecutorWorld) => {
      while ((await w.executor.advance(INSTANCE)).againInMs !== null);
    },
  };

  it('stops a creation in order when it is asked for in the middle of it', async () => {
    const { reserve } = w.addresses;
    w.addresses.reserve = async (...args) => {
      await w.service.remove(USER, w.instance.projectId, INSTANCE);
      return reserve(...args);
    };
    expect(await w.executor.advance(INSTANCE)).toEqual({
      state: S.PREPARING,
      againInMs: 0,
    });
    // Nothing joined behind the removal.
    expect(w.own()).toEqual([]);
    expect(w.released).toEqual([]);
    await drive(w);
    expect(w.instance.state).toBe(S.REMOVED);
    expect(w.attemptsOf()).toMatchObject([{ status: 'CANCELLED' }]);
  });

  it('stops an update too, and is asked again while something is left', async () => {
    await w.drive();
    await w.service.update(USER, w.instance.projectId, INSTANCE, [
      { component: 'api', from: 'artifact', ref: w.digest('d') },
    ]);
    await w.executor.advance(INSTANCE);
    await w.service.remove(USER, w.instance.projectId, INSTANCE);
    w.instance.lockExpiresAt = new Date(Date.now() + 1000);
    expect(await w.executor.advance(INSTANCE)).toEqual({
      state: S.REMOVING,
      againInMs: 10_000,
    });
    w.instance.lockExpiresAt = null;
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.REMOVED);
    await expect(
      w.service.update(USER, w.instance.projectId, INSTANCE, []),
    ).rejects.toThrow('being removed');
  });

  it('removes what reached its end during an update, unless somebody extended it', async () => {
    await w.drive();
    await w.service.update(USER, w.instance.projectId, INSTANCE, [
      { component: 'api', from: 'artifact', ref: w.digest('d') },
    ]);
    w.instance.expiresAt = new Date(Date.now() - 1);
    await w.service.extend(
      USER,
      w.instance.projectId,
      INSTANCE,
      new Date(Date.now() + 3_600_000),
    );
    await w.rounds.run();
    expect(w.instance.state).toBe(S.PREPARING);

    w.instance.expiresAt = new Date(Date.now() - 1);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    await drive(w);
    expect(w.instance.state).toBe(S.REMOVED);
  });
});

describe('the periodic round', () => {
  it('takes up what lost its job, and asks once for the same moment', async () => {
    const w = await executorWorld();
    await w.rounds.run();
    await w.rounds.run();
    expect(w.jobs.filter((j) => j.instanceId === INSTANCE)).toHaveLength(1);
    expect(w.told).toEqual([1, 1]);

    w.jobs.length = 0;
    w.instance.state = S.PREPARING;
    w.instance.lockExpiresAt = new Date(Date.now() + 60_000);
    await w.rounds.run();
    expect(w.jobs).toEqual([]);

    w.instance.state = S.REMOVING;
    await w.rounds.run();
    expect(w.jobs).toHaveLength(1);
  });

  it('notes on a ready instance that its disk limit does not hold, and takes it back', async () => {
    const w = await executorWorld();
    await w.drive();
    w.instance.ceiling = { ...w.instance.ceiling, diskMustHold: true } as never;
    w.disk.check = async () => new Map([[INSTANCE, 'it has 2 servers']]);
    await w.rounds.run();
    expect(w.instance).toMatchObject({
      state: S.READY,
      lastError: 'Its disk limit is not in force: it has 2 servers.',
    });
  });
});

describe('asking for one', () => {
  it('keeps what it is made of with the request, and what a person answered sealed', async () => {
    const w = await executorWorld();
    const { projectId } = w.instance;
    const input = {
      projectId,
      stackId: w.instance.stackId,
      clusterId: 'c1',
      origin: { via: 'api' as const },
      answers: { api: { PARTNER_URL: { use: 'source' as const } } },
      versions: [
        { component: 'api', from: 'artifact' as const, ref: w.digest('a') },
      ],
    };
    await expect(
      w.service.create(USER, {
        ...input,
        answers: { api: { STRIPE_KEY: { use: 'source' } } },
      }),
    ).rejects.toThrow('It is a password or key of the original');
    expect(w.admission.asked).toEqual([]);
    await w.service.create(USER, input);
    const [asked] = w.admission.asked;
    expect(asked).toMatchObject({
      requestedBy: REQUESTER,
      origin: { via: 'api', carriesKeys: false },
      versions: [{ component: 'api', image: { digest: w.digest('a') } }],
    });
    expect(asked.answersSealed).toMatch(/^sealed:/);
    expect(w.jobs).toHaveLength(1);

    const more = { ...input, originKey: 'ci-7' };
    w.instance.originKey = 'ci-7';
    expect(await w.service.create(USER, more)).toMatchObject({
      created: false,
      instance: { id: INSTANCE },
    });
    expect(w.admission.asked).toHaveLength(1);

    await expect(
      w.service.create(USER, {
        ...input,
        dependencyChoices: [{ name: 'mail', applicationId: w.neighbour.id }],
      }),
    ).rejects.toThrow('was not found');
    w.access.refuses.add('create');
    await expect(w.service.create(USER, input)).rejects.toThrow('Not allowed');
  });

  it('shows how far it is', async () => {
    const w = await executorWorld();
    await w.executor.advance(INSTANCE);
    w.settleReleases();
    await w.executor.advance(INSTANCE);
    const view = await w.service.get(USER, w.instance.projectId, INSTANCE);
    expect(view.attempt).toMatchObject({
      status: 'IN_PROGRESS',
      progress: 45,
      waitingFor: ['umami-umami', 'api'],
    });
    expect(view.components.map((c) => c.name).sort()).toEqual(NAMES);
    await expect(w.service.get(USER, 'other', INSTANCE)).rejects.toThrow(
      'not found',
    );
  });
});
