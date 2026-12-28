jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { fluiImageName } from '../../flui-registry/registry-image';
import {
  ALICE,
  CloneWorld,
  OTHER_PROJECT,
  cloneWorld,
} from '../testing/clone-world';
import { SECRETS, STACK_ID, id, unseal } from '../testing/stack-copy-world';

const plan = (w: CloneWorld, more: object = {}) =>
  w.service.plan(ALICE, w.projectId, STACK_ID, { name: 'Shop two', ...more });

/** Everything of the original, to be the same afterwards. */
const originalOf = (w: CloneWorld) =>
  JSON.stringify([
    w.source,
    w.tables.apps.filter((a) => a.stackId === STACK_ID),
    w.tables.installs.filter((i) => i.stackId === STACK_ID),
    w.tables.jobs.filter((j) => j.applicationId === id(11)),
    w.tables.endpoints,
  ]);

describe('a permanent copy, before it is asked for', () => {
  it('says that nothing separates it from an original in the same project', async () => {
    const w = cloneWorld();
    const said = await plan(w);
    expect(said).toMatchObject({
      possible: true,
      kind: 'clone',
      projectId: w.projectId,
      clusterId: 'c1',
      reachesOriginal: true,
      room: 'now',
      blocked: [],
    });
    expect(said.notes.join('\n')).toMatch(
      /same project as the original, and nothing separates their networks/,
    );
    expect(said.need.cpuMillicores).toBeGreaterThan(0);
    expect(w.cloneRow()).toBeUndefined();
    expect(w.ops.rows).toEqual([]);
  });

  it('says that the steps of flui.yaml on data are not run in it', async () => {
    const said = await plan(cloneWorld());
    expect(said.notes.join('\n')).toMatch(
      /`init` of flui\.yaml are not run in a permanent copy/,
    );
  });

  it('says it of another project of the cluster too, and not of another cluster', async () => {
    const w = cloneWorld();
    const near = await plan(w, { projectId: OTHER_PROJECT });
    expect(near.reachesOriginal).toBe(true);
    expect(near.notes.join('\n')).toMatch(
      /another project of the same cluster/,
    );
    w.source.sharedDependencies = [];
    w.tables.apps[0].env = [];
    w.tables.apps[0].configFiles = [];
    const far = await plan(w, { clusterId: 'c2' });
    expect(far).toMatchObject({ reachesOriginal: false, clusterId: 'c2' });
    expect(far.notes.join('\n')).not.toMatch(/separate/);
  });

  it('says which of its parts anybody could open from the internet', async () => {
    const w = cloneWorld();
    const opens = async () => {
      const said = await plan(w);
      return [
        said.creates.filter((c) => c.opensToInternet).map((c) => c.name),
        said.noted.filter((n) => n.code === 'public_address').length,
      ];
    };
    expect(await opens()).toEqual([['api'], 1]);
    w.tables.endpoints.push({
      ...w.tables.endpoints[0],
      id: id(79),
      gatewayConfig: { allowIps: ['198.51.100.7/32'] },
    } as never);
    expect(await opens()).toEqual([[], 0]);
  });

  it('names what is left empty, and what holds an address of the original', async () => {
    const said = await plan(cloneWorld());
    expect(said.needed.map((n) => `${n.component} ${n.variable}`)).toEqual(
      expect.arrayContaining(['api STRIPE_KEY']),
    );
    expect(said.notes.join('\n')).toMatch(/stay empty .*PUBLIC_URL of "api"/);
  });

  it('lists all that stands in its way at once', async () => {
    const w = cloneWorld();
    Object.assign(w.room, { canDeploy: false, reasonMessage: 'It is full.' });
    w.guests.push({ projectId: OTHER_PROJECT, state: 'ACTIVE' });
    w.tables.stacks.push({
      id: id(5),
      projectId: OTHER_PROJECT,
      name: 'Shop two',
      slug: 'shop-two',
      deletedAt: null,
    } as never);
    const said = await plan(w, { projectId: OTHER_PROJECT });
    expect(said.possible).toBe(false);
    expect(said.room).toBe('none');
    expect(said.blocked.map((b) => b.code)).toEqual([
      'STACK_NAME_TAKEN',
      'STACK_INSTANCE_GUEST_AREA',
      'STACK_INSTANCE_NO_ROOM',
    ]);
  });
});

describe('asking for a permanent copy', () => {
  it('records applications of the project at once, nothing of them switched on by itself', async () => {
    const w = cloneWorld();
    const before = originalOf(w);
    const made = await w.clone();
    const row = w.cloneRow();
    expect(made).toMatchObject({
      stackId: row.id,
      projectId: w.projectId,
      name: 'Shop two',
      state: 'making',
      copyOf: 'Shop',
      progress: 0,
    });
    expect(row).toMatchObject({
      origin: 'clone',
      slug: 'shop-two',
      createdBy: ALICE.userId,
      sharedDependencies: [
        { name: 'mail', applicationId: id(41), onCopy: 'share' },
      ],
    });
    expect(w.tables.instances).toEqual([]);
    expect(
      w
        .own()
        .map((a) => a.componentName)
        .sort(),
    ).toEqual(['api', 'postgres', 'umami-db', 'umami-umami']);
    for (const app of w.own()) {
      expect(app).toMatchObject({
        stackInstanceId: null,
        projectId: w.projectId,
        k8sNamespace: 'p-shop',
        deployOnPush: false,
        autoDeploy: false,
        status: 'pending',
      });
    }
    const jobs = w.tables.jobs.filter((j) => j.applicationId !== id(11));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].enabled).toBe(false);
    expect(w.jobs).toEqual([row.id]);
    expect(originalOf(w)).toBe(before);
  });

  it('has names, passwords and links of its own', async () => {
    const w = cloneWorld();
    await w.clone();
    const slugs = w.tables.apps.map((a) => a.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    const secrets = w.own().flatMap((a) => a.env.filter((e) => e.secret));
    const opened = secrets.map((e) => (e.value ? unseal(e.value) : ''));
    for (const secret of Object.values(SECRETS)) {
      expect(opened.join('\n')).not.toContain(secret);
    }
    const link = w.appOf('api').env.find((e) => e.name === 'DATABASE_URL');
    expect(link.externalSecretRef.secretName).toContain(
      w.appOf('postgres').slug,
    );
    const { cloning } = w.cloneRow();
    expect(cloning.snapshot).toMatch(/^sealed:/);
    expect(JSON.stringify(cloning)).not.toContain('a new one');
  });

  it('is made in another project, or on another cluster', async () => {
    const w = cloneWorld();
    await w.clone({ projectId: OTHER_PROJECT });
    expect(w.cloneRow().projectId).toBe(OTHER_PROJECT);
    expect(new Set(w.own().map((a) => a.k8sNamespace))).toEqual(
      new Set(['p-staging']),
    );
    const far = cloneWorld();
    far.source.sharedDependencies = [];
    far.tables.apps[0].env = [];
    far.tables.apps[0].configFiles = [];
    await far.clone({
      clusterId: 'c2',
      answers: [
        {
          component: 'umami-umami',
          name: 'UMAMI_ADMIN_PASSWORD',
          use: 'value',
          value: 'x',
        },
      ],
    });
    expect(far.cloneRow().clusterId).toBe('c2');
    expect(new Set(far.own().map((a) => a.clusterId))).toEqual(new Set(['c2']));
    expect(far.appOf('postgres').volumes[0].storageClass).toBeUndefined();
  });

  it.each<[string, (w: CloneWorld) => unknown, RegExp]>([
    [
      'without permission where it would go',
      (w) => {
        w.refuses.add(`app:create in ${OTHER_PROJECT}`);
        return { projectId: OTHER_PROJECT };
      },
      /Not allowed to app:create/,
    ],
    [
      'with a key that may not create',
      (w) => void w.refuses.add('create'),
      /Not allowed/,
    ],
    [
      'when the name is taken',
      () => ({ name: 'shop' }),
      /already has a stack called "shop"/,
    ],
    [
      'when there is no room',
      (w) => void Object.assign(w.room, { canDeploy: false }),
      /no room on this cluster/,
    ],
    [
      'when the cluster does not answer',
      (w) => void Object.assign(w.room, { silent: true }),
      /does not answer/,
    ],
    [
      'on a cluster that is not ready',
      (w) => void Object.assign(w.tables.clusters[0], { status: 'creating' }),
      /is not ready/,
    ],
    [
      'into a trial area',
      (w) => {
        w.guests.push({ projectId: OTHER_PROJECT, state: 'ACTIVE' });
        return { projectId: OTHER_PROJECT };
      },
      /trial area/,
    ],
    [
      'into a project that does not exist',
      () => ({ projectId: id(77) }),
      /not found/,
    ],
    [
      'when an image cannot be downloaded there',
      (w) =>
        void w.elsewhere.refused.push({
          component: 'api',
          field: 'image',
          reason: 'The image is private.',
        }),
      /The image is private/,
    ],
    [
      'with a key of the original',
      () => ({
        answers: [{ component: 'api', name: 'STRIPE_KEY', use: 'source' }],
      }),
      /password or key of the original/,
    ],
    [
      'with the code of a pull request',
      (w) => {
        w.tables.builds.push({
          id: id(200),
          applicationId: id(11),
          status: 'success',
          refType: 'pull_request',
          branch: '7',
          commitSha: 'abcdef1',
          imageRef: 'ghcr.io/acme/shop:pr-7',
          imageDigest: `sha256:${'e'.repeat(64)}`,
        } as never);
        return {
          versions: [{ component: 'api', from: 'pull_request', ref: '7' }],
        };
      },
      /pull request/,
    ],
    [
      'of a version nobody built',
      () => ({ versions: [{ component: 'api', from: 'branch', ref: 'new' }] }),
      /no finished build of new\. On GitHub, run the Flui workflow of its repository on that branch/,
    ],
  ])('is refused %s, and records nothing', async (_why, given, message) => {
    const w = cloneWorld();
    const before = originalOf(w);
    const dto = (given(w) ?? {}) as object;
    const rows = [w.tables.apps.length, w.tables.installs.length];
    await expect(w.clone(dto)).rejects.toThrow(message);
    expect(w.cloneRow()).toBeUndefined();
    expect([w.tables.apps.length, w.tables.installs.length]).toEqual(rows);
    expect(w.ops.rows).toEqual([]);
    expect(w.jobs).toEqual([]);
    expect(originalOf(w)).toBe(before);
  });

  it('looks for another code when a name is taken in its space, before it writes', async () => {
    const w = cloneWorld();
    const codes: string[] = [];
    const real = w.copies.remap.bind(w.copies);
    w.copies.remap = async (snapshot, request) => {
      const remap = await real(snapshot, request);
      codes.push(request.destination.code);
      if (codes.length === 1) remap.clashes.push('name api-taken');
      return remap;
    };
    await w.clone();
    expect(codes).toHaveLength(2);
    expect(w.appOf('api').slug).toBe(`api-${codes[1]}`);
  });

  it('gives up when every code is taken', async () => {
    const w = cloneWorld();
    const real = w.copies.remap.bind(w.copies);
    w.copies.remap = async (snapshot, request) => {
      const remap = await real(snapshot, request);
      remap.clashes.push('name api-taken');
      return remap;
    };
    await expect(w.clone()).rejects.toThrow(/already in use/);
    expect(w.cloneRow()).toBeUndefined();
  });
});

describe('a permanent copy being made', () => {
  it('starts every component, databases first, and is then a stack like any other', async () => {
    const w = cloneWorld();
    const { stackId, operationId } = await w.clone();
    await w.drive();
    expect(w.released.indexOf('postgres')).toBeLessThan(
      w.released.indexOf('api'),
    );
    expect([...w.released].sort()).toEqual([
      'api',
      'postgres',
      'umami-db',
      'umami-umami',
    ]);
    expect(w.cloneRow().cloning).toBeNull();
    expect(w.ops.rows.find((o) => o.id === operationId)).toMatchObject({
      operationType: 'clone_stack',
      status: 'COMPLETED',
      progress: 100,
    });
    expect(await w.service.progress(ALICE, w.projectId, stackId)).toMatchObject(
      { state: null, progress: 100, error: null },
    );
  });

  it('says what it waits for on the way', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    await w.executor.advance(stackId);
    const now = await w.service.progress(ALICE, w.projectId, stackId);
    expect(now).toMatchObject({ state: 'making', copyOf: 'Shop' });
    expect(now.waitingFor).toEqual(expect.arrayContaining(['postgres', 'api']));
    expect(now.components).toHaveLength(4);
  });

  it('goes on after the original is deleted, with its own copy of every image', async () => {
    const w = cloneWorld();
    const host = 'registry.flui.example';
    const [api] = w.tables.apps;
    const image = `${fluiImageName(host, api.id)}:4f1c2e9`;
    Object.assign(api, { imageRef: image, imageRegistryHost: host });
    Object.assign(
      w.tables.revisions.find((r) => r.applicationId === api.id),
      { imageRef: image },
    );
    const { stackId } = await w.clone();
    await w.executor.advance(stackId);
    expect(w.images).toEqual([
      expect.objectContaining({ from: api.id, to: w.appOf('api').id }),
    ]);
    const { tables } = w;
    for (const app of tables.apps.filter((a) => a.stackId === STACK_ID)) {
      app.deletedAt = new Date();
    }
    tables.installs
      .filter((i) => i.stackId === STACK_ID)
      .forEach((i) => Object.assign(i, { deletedAt: new Date() }));
    w.source.deletedAt = new Date();
    w.settleReleases();
    await w.drive();
    expect(w.cloneRow().cloning).toBeNull();
    expect(w.own().every((a) => a.status === 'running')).toBe(true);
    expect(w.appOf('api').imageRef).toContain(w.appOf('api').id);
  });

  it('can be cut short at any point and ends the same', async () => {
    for (let dieAt = 1; ; dieAt++) {
      const w = cloneWorld();
      const { stackId } = await w.clone();
      w.life.dieAt = w.life.calls + dieAt;
      for (let i = 0; i < 60 && !w.life.dead; i++) {
        const again = await w.executor.advance(stackId).catch(() => 0);
        if (again === null && !w.life.dead) break;
        w.settleReleases();
      }
      const died = w.life.dead;
      w.revive();
      if (w.cloneRow().cloning) await w.drive();
      await w.queue.round();
      expect([dieAt, w.cloneRow().cloning]).toEqual([dieAt, null]);
      expect([dieAt, [...w.released].sort()]).toEqual([
        dieAt,
        ['api', 'postgres', 'umami-db', 'umami-umami'],
      ]);
      expect(w.cloneOps().map((o) => o.status)).toEqual(['COMPLETED']);
      if (!died) {
        expect(dieAt).toBeGreaterThan(50);
        break;
      }
    }
  });

  it('is worked on by one worker at a time', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    const held = await w.clones.hold(stackId, 60_000);
    expect(await w.executor.advance(stackId)).toBeNull();
    expect(w.released).toEqual([]);
    expect(await w.clones.unattended()).toEqual([]);
    await w.clones.release(held);
    expect(await w.clones.unattended()).toEqual([stackId]);
  });

  it('cannot be copied, regrouped or ungrouped meanwhile', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    const project = { id: w.projectId, slug: 'shop' };
    const change = { stackId, project, components: [] };
    await expect(w.membership.setComponents(change)).rejects.toMatchObject({
      response: { code: 'STACK_CLONING' },
    });
    await expect(w.membership.dissolve(stackId, w.projectId)).rejects.toThrow(
      /still being made/,
    );
    Object.assign(w.view, w.cloneRow(), { cloning: 'making' });
    await expect(
      w.copies.openForCopy(ALICE, w.projectId, stackId),
    ).rejects.toMatchObject({ response: { code: 'STACK_CLONING' } });
  });
});

describe('a permanent copy that stopped', () => {
  async function stopped(name = 'postgres') {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    for (let i = 0; i < 6 && !w.released.includes(name); i++) {
      await w.executor.advance(stackId);
      if (!w.released.includes(name)) w.settleReleases();
    }
    w.failRelease(name);
    return { w, stackId };
  }

  it('asks for a look at data that may be half changed, and goes on once a person vouches for it', async () => {
    const { w, stackId } = await stopped();
    await w.executor.advance(stackId);
    const now = await w.service.progress(ALICE, w.projectId, stackId);
    expect(now.state).toBe('needs_check');
    expect(now.error).toMatch(/"postgres" is not running/);
    expect(now.error).not.toMatch(/temporary/);
    expect(w.appOf('postgres').status).toBe('stopped');
    await expect(
      w.service.retry(ALICE, w.projectId, stackId),
    ).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_DATA_UNCERTAIN' },
    });
    const again = await w.service.retry(ALICE, w.projectId, stackId, true);
    expect(again).toMatchObject({ state: 'making', error: null });
    await w.drive();
    expect(w.cloneRow().cloning).toBeNull();
    expect(w.cloneOps().map((o) => o.status)).toEqual(['FAILED', 'COMPLETED']);
  });

  it('is not tried again without permission, without room, or while it is being made', async () => {
    const { w, stackId } = await stopped();
    await expect(
      w.service.retry(ALICE, w.projectId, stackId, true),
    ).rejects.toThrow(/being made already/);
    await w.executor.advance(stackId);
    w.refuses.add('app:deploy');
    await expect(
      w.service.retry(ALICE, w.projectId, stackId, true),
    ).rejects.toThrow(/Not allowed to app:deploy/);
    w.refuses.clear();
    w.room.canDeploy = false;
    await expect(
      w.service.retry(ALICE, w.projectId, stackId, true),
    ).rejects.toThrow(/no room/);
    expect(w.cloneRow().cloning.state).toBe('needs_check');
  });

  it('is given up without touching anything it did not make', async () => {
    const { w, stackId } = await stopped();
    await w.executor.advance(stackId);
    const before = originalOf(w);
    const mine = [
      w.appOf('api').id,
      ...w.tables.installs
        .filter((i) => i.stackId === stackId)
        .map((i) => i.id),
    ];
    // Somebody else's, in the same space.
    const bystander = { ...w.tables.apps[4], id: id(500), stackId };
    w.tables.apps.push(bystander as never);
    const said = await w.service.abandon(ALICE, w.projectId, stackId);
    expect(said.state).toBe('leaving');
    await w.drive();
    expect([...w.removed].sort()).toEqual([...mine].sort());
    expect(w.cloneRow().deletedAt).toBeInstanceOf(Date);
    expect(w.cloneRow().cloning).toBeNull();
    expect((bystander as { deletedAt: unknown }).deletedAt).toBeNull();
    expect(originalOf(w)).toBe(before);
  });

  it('is given up while it is being made: what was going on no longer counts', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    await w.executor.advance(stackId);
    const held = await w.clones.hold(stackId, 60_000);
    await w.service.abandon(ALICE, w.projectId, stackId);
    expect(await w.clones.keep(held, 60_000)).toBe(false);
    expect(await w.executor.advance(stackId)).toBeNull();
    expect(w.removed).toEqual([]);
    await w.clones.release(held);
    const started = w.released.length;
    await w.drive();
    expect(w.released).toHaveLength(started);
    expect(w.own()).toEqual([]);
    expect(w.cloneOps().map((o) => o.status)).toEqual(['CANCELLED']);
  });

  it('is not given up without permission, and a finished one never is', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    w.refuses.add('app:delete');
    await expect(
      w.service.abandon(ALICE, w.projectId, stackId),
    ).rejects.toThrow(/Not allowed to app:delete/);
    expect(w.cloneRow().cloning.state).toBe('making');
    w.refuses.clear();
    await w.drive();
    await expect(
      w.service.abandon(ALICE, w.projectId, stackId),
    ).rejects.toThrow(/not being made as a copy/);
    await expect(
      w.service.abandon(ALICE, w.projectId, STACK_ID),
    ).rejects.toThrow(/not being made as a copy/);
    expect(w.removed).toEqual([]);
  });

  it('stays on record with the reason while something cannot be removed', async () => {
    const w = cloneWorld();
    const { stackId } = await w.clone();
    w.deploys.fails = 'the cluster does not answer';
    await w.service.abandon(ALICE, w.projectId, stackId);
    await w.drive();
    expect(await w.clones.unattended()).toEqual([stackId]);
    expect(
      (await w.service.progress(ALICE, w.projectId, stackId)).error,
    ).toMatch(/"api": Its removal stopped before it was finished/);
    w.deploys.fails = null;
    await w.drive();
    expect(w.own()).toEqual([]);
  });
});
