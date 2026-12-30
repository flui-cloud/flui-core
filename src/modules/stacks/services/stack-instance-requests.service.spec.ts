jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ForbiddenException } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import {
  DEFAULT_INSTANCE_LIMITS,
  forkLimits,
} from '../core/instance-limits.core';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { INSTANCE, REQUESTER, executorWorld } from '../testing/executor-world';
import { SECRETS, STACK_ID, unseal } from '../testing/stack-copy-world';
import {
  ADMIN,
  BOB,
  PROJECT_A,
  PROJECT_B,
  codeOf,
  grant,
  stackWorld,
} from '../testing/stack-world';
import { instanceNotIsolated } from '../stack-errors';
import { wireInstanceRequests } from '../testing/wire-instance-requests';
import { wireStackInstances } from '../testing/wire-instances';
import { CopyImagesService } from './copy-images.service';
import { codes } from '../testing/copy-note-words';

const USER = { userId: REQUESTER } as never;
const HOUR = 3_600_000;
/** No pull request among them: what is asked goes on as it is. */
const asAsked = async (_: string, versions: object[], originKey?: string) => ({
  versions,
  originKey,
});
const AS_ASKED = { of: asAsked, ofNew: asAsked };

const NOT_COPIED = {
  withheld: async () => new Map(),
  askOf: async () => undefined,
} as never;

async function world(pullRequests: object = AS_ASKED) {
  const w = await executorWorld();
  const { projectId } = w.instance;
  Object.assign(w.view, { clusterId: 'c1', slug: 'shop' });
  w.instance.stack = { name: 'Shop' } as never;
  const forecast = {
    limits: DEFAULT_INSTANCE_LIMITS,
    counted: { stack: 1, project: 1, installation: 4 },
    need: {
      cpuMillicores: 500,
      memoryMi: 512,
      peakMemoryMi: 2048,
      storageMi: 15360,
    },
    room: 'now' as string | null,
    expiresAt: new Date(Date.now() + 72 * HOUR),
    blocked: [] as { code: string; message: string }[],
  };
  Object.assign(w.admission, {
    foresee: async () => ({ ...forecast, blocked: [...forecast.blocked] }),
    limitsOf: async (_: unknown, _p: string, fork = false) =>
      fork ? forkLimits(DEFAULT_INSTANCE_LIMITS) : DEFAULT_INSTANCE_LIMITS,
  });
  const inspected: string[] = [];
  const askedAs = new Set<string>();
  const registry = { image: { state: 'found', architectures: ['x86'] } };
  const images = new CopyImagesService(
    {
      asPulledBy: async (app: { userId: string }, ref: string) => {
        inspected.push(ref);
        askedAs.add(app.userId);
        return registry.image as never;
      },
    } as never,
    {
      liveNodeFacts: async () =>
        new Map([['n1', { takesNewApps: true, architecture: 'x86' }]]),
    } as never,
    w.reader,
  );
  w.place.check = async (snapshot, remap, by) =>
    images.check(snapshot, remap, by);
  const published = new Map<string, object[]>();
  const instances = w.repositories.get(StackInstanceEntity) as never;
  const copied: string[] = [];
  const api = wireInstanceRequests(
    w.service,
    new InstanceWorkRepository(instances),
    { get: async () => w.view } as never,
    w.copies,
    { published: async () => published } as never,
    w.admission as never,
    {
      assertCanOnInstance: async () => undefined,
      canOnInstance: async () => !w.access.refuses.has('read'),
      assertCanCopyData: async (_user: unknown, from: { id: string }[]) => {
        copied.push(...from.map((a) => a.id));
        if (w.access.refuses.has('copy')) throw new ForbiddenException();
      },
    } as never,
    {
      preview: async () => {
        return {
          applications: [],
          databases: [],
          volumes: [
            {
              name: 'data',
              namespace: 'i-shop-c0d3x1',
              applicationName: 'postgres',
              sizeLabel: '10 GiB',
              storageClass: 'local-path',
            },
          ],
          totalBytes: 10,
          totalLabel: '10 GiB',
          volumesKnown: true,
          dataWarning: 'It cannot be undone.',
          notes: [],
        };
      },
    } as never,
    {
      abandon: async () => {
        w.instance.state = S.ABANDONED;
        return w.instance;
      },
    } as never,
    w.sleep,
    instances,
    w.repositories.get(ApplicationEntity) as never,
    pullRequests as never,
    w.realData,
    w.instances,
    NOT_COPIED,
    w.chosen.settings,
    w.planned as never,
    w.leaving,
    {
      assertReady: async () => {
        if (!w.space.isolated) throw instanceNotIsolated();
        return {} as never;
      },
    },
  );
  codes(api, 'plan', 'planWithData', 'planDataAgain');
  return {
    ...w,
    api,
    copied,
    projectId,
    forecast,
    inspected,
    askedAs,
    registry,
    published,
  };
}

describe('what is said of one that sleeps', () => {
  it('says since when, asked by whom, and when the others fall asleep', async () => {
    const w = await world();
    await w.drive();
    for (const app of w.own()) app.replicas ||= 1;
    const at = [USER, w.projectId, INSTANCE] as const;
    expect(await w.api.get(...at)).toMatchObject({
      asleep: null,
      fallsAsleepAt: null,
    });

    Object.assign(w.admission, {
      limitsOf: async () => ({
        ...DEFAULT_INSTANCE_LIMITS,
        sleepAfterHours: 8,
      }),
    });
    w.instance.addresses = { web: { fqdn: 'web.example.test' } } as never;
    w.instance.activeAt = new Date();
    w.instance.updatedAt = new Date(Date.now() - 40 * HOUR);
    expect((await w.api.get(...at)).fallsAsleepAt).toEqual(
      new Date(w.instance.activeAt.getTime() + 8 * HOUR),
    );

    expect(await w.api.sleep(...at)).toMatchObject({
      state: 'asleep',
      asleep: { by: 'person', stopped: false },
      fallsAsleepAt: null,
    });
    await w.drive();
    expect((await w.api.get(...at)).asleep).toEqual({
      since: w.instance.asleep.since,
      by: 'person',
      stopped: true,
    });
    expect(await w.api.wake(...at)).toMatchObject({
      state: 'preparing',
      asleep: { stopped: true },
    });
    await w.drive();
    expect(await w.api.get(...at)).toMatchObject({
      state: 'ready',
      asleep: null,
    });
  });
});

describe('the instance of a closed pull request', () => {
  it('says that it goes before its own end, here and in the list', async () => {
    const w = await world();
    await w.drive();
    const at = [USER, w.projectId, INSTANCE] as const;
    expect((await w.api.get(...at)).goesAwayAt).toEqual(w.instance.expiresAt);
    const closedAt = new Date(Date.now() - HOUR);
    const { stackId } = w.instance;
    Object.assign(w.instance, {
      originKey: 'pull-request:42:1',
      expiresAt: new Date(Date.now() + 72 * HOUR),
      stack: { name: 'Shop', previews: { remove: true, removeAfterHours: 24 } },
    });
    Object.assign(w.repositories.get(StackInstanceEntity), {
      manager: {
        query: async () => [] as object[],
        find: async (entity: unknown) =>
          entity === StackPullRequestEntity
            ? [{ stackId, githubRepositoryId: '42', number: 1, closedAt }]
            : [{ githubRepositoryId: '42', application: { stackId } }],
      },
    });
    const goesAwayAt = new Date(closedAt.getTime() + 24 * HOUR);
    expect(await w.api.get(...at)).toMatchObject({
      goesAwayAt,
      expiresAt: w.instance.expiresAt,
    });
    expect(await w.api.list(USER, w.projectId, stackId)).toMatchObject([
      { goesAwayAt },
    ]);
  });
});

describe('the new backup one that stopped would go on with', () => {
  const JOB = '0b0c0d0e-0000-4000-8000-000000000011';
  const BACKUP = '0b0c0d0e-0000-4000-8000-000000000012';
  const takenAt = '2026-12-20T10:00:00.000Z';

  async function stopped(state = S.FAILED, real: object | null = null) {
    const w = await world();
    await w.drive();
    const id = '0b0c0d0e-0000-4000-8000-000000000013';
    const source = { id: 'src-db', deletedAt: null as Date | null };
    w.repositories.get(ApplicationEntity).rows.push(source as never);
    const query = jest.fn(async (sql: string) =>
      sql.includes('"backup_jobs"')
        ? [{ jobId: JOB, id: BACKUP, takenAt, applicationId: source.id }]
        : [
            {
              asked: { at: '2026-12-20T09:00:00.000Z', generation: 2 },
              renewed: real ? 2 : 1,
              real,
              fresh: { generation: 2, of: { db: { jobId: JOB } } },
            },
          ],
    );
    Object.assign(w.repositories.get(StackInstanceEntity), {
      manager: { query },
    });
    Object.assign(w.instance, {
      id,
      state,
      realData: { by: 'u', at: takenAt, generation: 2, databases: [] },
    });
    const told = async () =>
      (await w.api.get(USER, w.projectId, id)).newBackups;
    return { ...w, told, source, query };
  }

  it('is told with when it was taken, to whoever may copy that data', async () => {
    const w = await stopped();
    const there = [{ component: 'db', artifactId: BACKUP, takenAt }];
    expect(await w.told()).toEqual(there);
    expect(w.copied).toEqual(['src-db']);
    w.access.refuses.add('copy');
    expect(await w.told()).toEqual([]);
    w.access.refuses.clear();
    w.source.deletedAt = new Date();
    expect(await w.told()).toEqual([]);
  });

  it('is not told once the data is in, and of one that did not stop', async () => {
    const ready = { generation: 2, state: 'ready' };
    expect(await (await stopped(S.FAILED, ready)).told()).toEqual([]);
    expect(await (await stopped(S.NEEDS_CHECK)).told()).toHaveLength(1);
    for (const state of [S.PREPARING, S.READY]) {
      const w = await stopped(state);
      expect(await w.told()).toEqual([]);
      expect(w.query).not.toHaveBeenCalled();
    }
  });
});

describe('what a temporary instance would be', () => {
  it('says what is copied, made anew, left empty and missing, and never a value', async () => {
    const { api, projectId, admission, tables } = await world();
    const plan = await api.plan(USER, projectId, STACK_ID, {});
    expect(plan).toMatchObject({
      kind: 'instance',
      possible: true,
      clusterId: 'c1',
      room: 'now',
      need: { cpuMillicores: 500, memoryMi: 2048, storageMi: 15360 },
      limits: { perStack: 3 },
      counted: { installation: 4 },
      closedNetwork: false,
    });
    expect(plan.creates.map((c) => c.name)).toEqual(
      expect.arrayContaining(['api', 'postgres']),
    );
    expect(plan.creates.find((c) => c.name === 'postgres').volumes).toEqual([
      'data',
    ]);
    expect(plan.needed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ component: 'api', variable: 'STRIPE_KEY' }),
        expect.objectContaining({
          component: 'umami-umami',
          variable: 'UMAMI_ADMIN_PASSWORD',
        }),
      ]),
    );
    expect(plan.notes.join(' ')).toContain('000000 stands in for it here');
    const told = JSON.stringify(plan);
    for (const secret of Object.values(SECRETS)) {
      expect(told).not.toContain(secret);
    }
    expect(admission.asked).toEqual([]);
    expect(tables.instances).toHaveLength(1);
  });

  it('is not possible with a limit in the way or a version that is not built', async () => {
    const { api, projectId, forecast } = await world();
    forecast.blocked.push({ code: 'STACK_INSTANCE_LIMIT', message: 'full' });
    const plan = await api.plan(USER, projectId, STACK_ID, {
      versions: [{ component: 'api', from: 'branch', ref: 'feature/x' }],
    });
    expect(plan.possible).toBe(false);
    expect(plan.refused).toEqual([]);
    expect(plan.blocked).toMatchObject([
      { code: 'STACK_INSTANCE_LIMIT' },
      { code: 'STACK_INSTANCE_NOT_BUILT' },
    ]);
    expect(plan.creates.find((c) => c.name === 'api')).toMatchObject({
      from: 'branch',
      version: 'feature/x',
      toBuild: true,
    });
  });

  it('says that the instance of a key already there comes back, whatever the limits', async () => {
    const { api, projectId, instance, forecast, access } = await world();
    forecast.blocked = [{ code: 'STACK_INSTANCE_LIMIT', message: 'Too many.' }];
    instance.originKey = 'job-1';
    const plan = (originKey?: string) =>
      api.plan(USER, projectId, STACK_ID, { originKey });
    expect(await plan('job-1')).toMatchObject({
      possible: true,
      blocked: [],
      existingInstanceId: INSTANCE,
      notes: expect.arrayContaining([
        expect.stringContaining('asking gives that one back'),
      ]),
    });
    for (const key of ['job-2', undefined]) {
      expect(await plan(key)).toMatchObject({
        possible: false,
        existingInstanceId: null,
      });
    }
    access.refuses.add('read');
    expect((await plan('job-1')).existingInstanceId).toBeNull();
  });

  it('carries what is copied and what starts empty into each request with data', async () => {
    const { api, projectId, instance } = await world();
    const databases = [{ component: 'nobody', use: 'copy' as const }];
    const dto = { confirm: 'Shop', databases };
    instance.state = S.READY;
    for (const asked of [
      () => api.planWithData(USER, projectId, STACK_ID, { databases }),
      () => api.createWithData(USER, projectId, STACK_ID, dto, { via: 'api' }),
      () => api.planDataAgain(USER, projectId, INSTANCE, { databases }),
      () => api.recreateWithData(USER, projectId, INSTANCE, dto),
    ]) {
      await expect(asked()).rejects.toThrow('"nobody"');
    }
    const chosen = [{ component: 'umami-db', use: 'empty' as const }];
    const { choices, databases: copied } = await api.planDataAgain(
      USER,
      projectId,
      INSTANCE,
      { databases: chosen },
    );
    expect(choices).toContainEqual(
      expect.objectContaining({
        ...chosen[0],
        engine: 'postgres',
        uses: ['copy', 'empty'],
        confirm: null,
      }),
    );
    expect(copied.map((d) => d.name)).toEqual(['postgres']);
  });

  it('says beforehand that a pull request does not run where servers are not kept apart', async () => {
    const { api, projectId, space } = await world();
    const versions = [
      { component: 'api', from: 'pull_request' as const, ref: '7' },
    ];
    const blocks = async (dto: object) =>
      (await api.plan(USER, projectId, STACK_ID, dto)).blocked.map(
        (b) => b.code,
      );
    space.isolated = false;
    expect(await blocks({ versions })).toContain('STACK_INSTANCE_NOT_ISOLATED');
    expect(await blocks({})).not.toContain('STACK_INSTANCE_NOT_ISOLATED');
    space.isolated = true;
    expect(await blocks({ versions })).not.toContain(
      'STACK_INSTANCE_NOT_ISOLATED',
    );
  });

  it('is not possible for a key whose instance has the data of the original', async () => {
    const { api, projectId, instance } = await world();
    Object.assign(instance, { originKey: 'job-1', realData: { by: 'u' } });
    const ask = { originKey: 'job-1' };
    const plan = await api.plan(USER, projectId, STACK_ID, ask);
    expect(plan).toMatchObject({
      possible: false,
      blocked: [{ code: 'STACK_INSTANCE_REAL_DATA' }],
      existingInstanceId: INSTANCE,
    });
    expect(plan.notes.join()).not.toContain('gives that one back');
    expect(
      await codeOf(api.create(USER, projectId, STACK_ID, ask, 'dashboard')),
    ).toBe('STACK_INSTANCE_REAL_DATA');
    const preview = api.create(USER, projectId, STACK_ID, ask, 'pull_request');
    expect(await preview).toMatchObject({ id: INSTANCE, created: false });
  });

  it('refuses a key of the original, and lets an address of it through', async () => {
    const { api, projectId } = await world();
    const answers = [
      { component: 'api', name: 'PARTNER_URL', use: 'source' as const },
    ];
    expect(
      await api.plan(USER, projectId, STACK_ID, { answers }),
    ).toMatchObject({ possible: true, refused: [] });
    const key = {
      component: 'api',
      name: 'STRIPE_KEY',
      use: 'source' as const,
    };
    const plan = await api.plan(USER, projectId, STACK_ID, {
      answers: [...answers, key],
    });
    expect(plan.possible).toBe(false);
    expect(plan.refused).toMatchObject([
      { component: 'api', field: 'variable STRIPE_KEY' },
    ]);
    const twice = api.plan(USER, projectId, STACK_ID, { answers: [key, key] });
    expect(await codeOf(twice)).toBe(400);
  });

  it('names an application chosen for a dependency only to who may read it', async () => {
    const { api, projectId, neighbour } = await world();
    const plan = api.plan(USER, projectId, STACK_ID, {
      dependencyChoices: [{ name: 'mail', applicationId: neighbour.id }],
    });
    await expect(plan).rejects.toThrow('was not found');
  });

  it('asks whether the images are there only for another cluster', async () => {
    const { api, projectId, inspected, askedAs, registry, tables, mail } =
      await world();
    await api.plan(USER, projectId, STACK_ID, {});
    expect(inspected).toEqual([]);

    // What the stack shares stays on its cluster, so it would be refused first.
    tables.stacks[0].sharedDependencies = [
      { name: 'mail', applicationId: mail.id, onCopy: 'ask' as never },
    ];
    const elsewhere = {
      clusterId: 'c2',
      dependencyChoices: [{ name: 'mail', address: 'mail.example.org' }],
    };
    registry.image = { state: 'found', architectures: ['arm'] };
    const plan = await api.plan(USER, projectId, STACK_ID, elsewhere);
    expect(inspected).toHaveLength(4);
    expect(plan.possible).toBe(false);
    expect(plan.refused[0]).toMatchObject({ field: 'image' });
    expect(plan.refused[0].reason).toMatch(/runs on Arm servers/);
    expect([...askedAs]).toEqual([REQUESTER]);

    expect(
      await codeOf(api.create(USER, projectId, STACK_ID, elsewhere, 'api')),
    ).toBe('STACK_COPY_REFUSED');
  });
});

describe('one that shares an application with its stack', () => {
  const MAIL = '"mail" of the original';

  it('is open to anybody only when that is asked for, and names it then', async () => {
    const { api, projectId, view, admission, instance } = await world();
    Object.assign(view, { instanceDefaults: { signIn: false } });
    const plan = (dto: object) => api.plan(USER, projectId, STACK_ID, dto);
    const usual = await plan({});
    expect(usual).toMatchObject({ signIn: true, usedByAnybody: [] });
    expect(usual.notes.join()).toContain('ask for a sign-in');
    const open = await plan({ signIn: false });
    expect(open).toMatchObject({ signIn: false, usedByAnybody: [MAIL] });
    expect(open.notes.join()).toContain(`uses ${MAIL} through it`);

    const make = (dto: object) =>
      api.create(USER, projectId, STACK_ID, dto, 'api');
    expect((await make({})).notes.join()).toContain('ask for a sign-in');
    const { notes } = await make({ signIn: false });
    expect(notes.join()).toContain(`uses ${MAIL} through it`);
    expect(admission.asked.map((a) => a.settings)).toEqual([
      undefined,
      { signIn: false, through: [MAIL] },
    ]);

    const get = () => api.get(USER, projectId, INSTANCE);
    expect(await get()).toMatchObject({ signIn: true, usedByAnybody: [] });
    instance.settings = { signIn: false, through: [MAIL] };
    expect(await get()).toMatchObject({ usedByAnybody: [MAIL] });
    instance.realData = { by: 'u', generation: 1 } as never;
    expect(await get()).toMatchObject({ signIn: true, usedByAnybody: [] });
  });

  it('is told what that means only while it reaches the application', async () => {
    const { api, projectId, view } = await world();
    const told = (plan: { noted: { code: string }[] }) =>
      plan.noted
        .map((n) => n.code)
        .filter((c) => /^(shares_with|used_by)/.test(c));
    const plan = (dto: object) => api.plan(USER, projectId, STACK_ID, dto);
    expect(told(await plan({}))).toEqual(['shares_with_original']);
    Object.assign(view, { instanceDefaults: { signIn: false } });
    expect(told(await plan({}))).toEqual([
      'used_by_who_signs_in',
      'shares_with_original',
    ]);
    const withData = await api.planWithData(USER, projectId, STACK_ID, {});
    expect(told(withData)).toEqual([]);
    expect(withData.noted.map((n) => n.code)).toContain('no_backups');
    expect(withData.notes).toEqual(withData.noted.map((n) => n.message));
    expect(withData.notes.join()).not.toContain('together with the original');
    expect(withData.realData.notes.join()).toContain(
      'for as long as it exists, the copy reaches neither the internet nor what the stack shares',
    );
  });
});

describe('the plan an agent asks for', () => {
  it('says beforehand that it would not be made', async () => {
    const { api, projectId, view, tables } = await world();
    Object.assign(view, { instanceDefaults: { signIn: false } });
    tables.stacks[0].sharedDependencies = [];
    const plan = (dto: object, via: 'mcp' | 'api') =>
      api.plan(USER, projectId, STACK_ID, dto, via);
    expect(await plan({}, 'api')).toMatchObject({
      signIn: false,
      blocked: [],
    });
    expect(await plan({}, 'mcp')).toMatchObject({
      possible: false,
      signIn: false,
      blocked: [{ code: 'STACK_INSTANCE_OPEN' }],
    });
    for (const signIn of [true, false]) {
      expect(await plan({ signIn }, 'mcp')).toMatchObject({
        signIn,
        blocked: [],
      });
    }
  });
});

describe('why the network of one cannot be chosen', () => {
  it('is in the plan before anybody asks for another', async () => {
    const forked = async (_: string, versions: object[]) => ({
      versions,
      pullRequest: { repository: 'x/shop', number: 3, fork: true },
    });
    const { api, projectId, instance } = await world();
    const why = async (planned: Promise<{ network: object }>) =>
      (await planned).network;
    const args = [USER, projectId, STACK_ID] as const;
    expect(await why(api.plan(...args, {}))).toMatchObject({
      closedBecause: null,
    });
    expect(
      await why(api.plan(...args, { network: { mode: 'closed' } })),
    ).toMatchObject({ mode: 'closed', closedBecause: null });
    expect(await why(api.planWithData(...args, {}))).toMatchObject({
      mode: 'closed',
      closedBecause: 'data',
    });
    const key = {
      component: 'api',
      name: 'STRIPE_KEY',
      use: 'original' as const,
    };
    expect(
      await why(api.planWithData(...args, { dataKeys: [key] } as never)),
    ).toMatchObject({ closedBecause: 'data' });

    Object.assign(instance, { originKey: 'job-1' });
    const there = () => why(api.plan(...args, { originKey: 'job-1' }));
    expect(await there()).toMatchObject({ closedBecause: null });
    instance.realData = { by: 'u', generation: 1 } as never;
    expect(await there()).toMatchObject({ closedBecause: 'data' });

    const other = await world({ of: forked, ofNew: forked });
    const foreseen = jest.spyOn(other.admission as never, 'foresee' as never);
    expect(
      await why(other.api.plan(USER, other.projectId, STACK_ID, {})),
    ).toMatchObject({ mode: 'closed', closedBecause: 'fork' });
    // Its limits are those of forks already in the plan.
    expect(foreseen).toHaveBeenCalledWith(
      expect.objectContaining({ fork: true }),
    );
  });
});

describe('the network and the sign-in of one', () => {
  const list = {
    mode: 'listed' as const,
    addresses: [
      {
        address: '192.0.2.10',
        ports: [{ port: 5432, protocol: 'TCP' as const }],
      },
    ],
  };

  it('are in the plan as it would be made, with what that means', async () => {
    const { api, projectId, view } = await world();
    const plan = (dto: object = {}) => api.plan(USER, projectId, STACK_ID, dto);
    expect(await plan()).toMatchObject({
      network: {
        mode: 'open',
        addresses: [],
        means: expect.stringContaining('can reach the internet'),
      },
      signIn: true,
    });
    expect(await plan({ network: list, signIn: false })).toMatchObject({
      possible: true,
      network: {
        mode: 'listed',
        addresses: [{ address: '192.0.2.10/32' }],
        means: expect.stringContaining('only the addresses listed'),
      },
      signIn: false,
    });
    Object.assign(view, { instanceDefaults: { network: { mode: 'closed' } } });
    expect(await plan()).toMatchObject({ network: { mode: 'closed' } });
  });

  it('are refused in the plan with their reason, next to what else is in the way', async () => {
    const { api, projectId, forecast, chosen } = await world();
    forecast.blocked = [{ code: 'STACK_INSTANCE_LIMIT', message: 'full' }];
    chosen.place.servers.push('192.0.2.10');
    const plan = await api.plan(USER, projectId, STACK_ID, { network: list });
    expect(plan.possible).toBe(false);
    expect(plan.blocked).toMatchObject([
      { code: 'STACK_INSTANCE_LIMIT' },
      {
        code: 'STACK_INSTANCE_NETWORK',
        message: expect.stringContaining('a server of this Flui'),
      },
    ]);
  });

  it('are closed with data of the original, whatever its stack says', async () => {
    const { api, projectId, view } = await world();
    Object.assign(view, {
      instanceDefaults: { network: { mode: 'open' }, signIn: false },
    });
    const plan = await api.planWithData(USER, projectId, STACK_ID, {});
    expect(plan).toMatchObject({ network: { mode: 'closed' }, signIn: true });
    expect(plan.network.means).not.toContain('shares');
    expect(plan.notes.join()).toContain('it holds data of the original');
  });

  it('are shown on the one there is, and in the plan for its key', async () => {
    const { api, projectId, instance } = await world();
    const get = () => api.get(USER, projectId, INSTANCE);
    expect(await get()).toMatchObject({
      network: { mode: 'open' },
      signIn: true,
    });
    Object.assign(instance, {
      originKey: 'job-1',
      settings: { network: list, signIn: false },
    });
    expect(await get()).toMatchObject({
      network: { mode: 'listed', addresses: list.addresses },
      signIn: false,
    });
    const plan = await api.plan(USER, projectId, STACK_ID, {
      originKey: 'job-1',
      network: { mode: 'open' },
    });
    expect(plan).toMatchObject({
      possible: false,
      network: { mode: 'listed' },
      signIn: false,
      blocked: [{ code: 'STACK_INSTANCE_NETWORK' }],
    });
    Object.assign(instance, { realData: { by: 'u', generation: 1 } });
    expect(await get()).toMatchObject({
      network: { mode: 'closed', addresses: [] },
      signIn: true,
    });
  });

  it('reach the instance that is made', async () => {
    const { api, projectId, admission } = await world();
    const made = await api.create(
      USER,
      projectId,
      STACK_ID,
      { network: { mode: 'closed' }, signIn: false },
      'dashboard',
    );
    expect(admission.asked[0].settings).toEqual({
      network: { mode: 'closed' },
      signIn: false,
      through: ['"mail" of the original'],
    });
    expect(made).toMatchObject({ created: true });
  });
});

describe('asking for, changing and removing one', () => {
  it('takes what the commit of a pull request gives, and first what a person says', async () => {
    const value = (value: string) => ({ use: 'value' as const, value });
    const { api, projectId, admission } = await world({
      ofNew: async (_: string, versions: object[]) => ({
        versions,
        answers: {
          api: {
            STRIPE_KEY: value('of the commit'),
            NEW_FLAG: { ...value('on'), adds: true },
          },
        },
        notes: ['Said about its flui.yaml.'],
      }),
    });
    const dto = {
      answers: [
        {
          component: 'api',
          name: 'STRIPE_KEY',
          use: 'value' as const,
          value: 'of the person',
        },
      ],
    };
    const plan = await api.plan(USER, projectId, STACK_ID, dto);
    expect(plan).toMatchObject({ possible: true, refused: [] });
    expect(plan.needed).not.toContainEqual(
      expect.objectContaining({ variable: 'STRIPE_KEY' }),
    );
    expect(plan.notes).toContain('Said about its flui.yaml.');
    const made = await api.create(USER, projectId, STACK_ID, dto, 'api');
    expect(made.notes).toEqual(['Said about its flui.yaml.']);
    const sealed = unseal(admission.asked[0].answersSealed);
    expect(sealed).toContain('of the person');
    expect(sealed).not.toContain('of the commit');
    expect(sealed).toContain('NEW_FLAG');
  });

  it('has nothing written down of a choice but what a choice is made of', async () => {
    const { api, projectId, admission, tables, mail } = await world();
    tables.stacks[0].sharedDependencies = [
      { name: 'mail', applicationId: mail.id, onCopy: 'ask' as never },
    ];
    const choice = { name: 'mail', address: 'mail.example.org', more: 'x' };
    await api.create(
      USER,
      projectId,
      STACK_ID,
      { dependencyChoices: [choice] },
      'api',
    );
    expect(admission.asked[0].dependencyChoices).toEqual([
      { name: 'mail', address: 'mail.example.org' },
    ]);
  });

  it('gives the same one back for the same key', async () => {
    const { api, projectId, instance, admission } = await world();
    const made = await api.create(
      USER,
      projectId,
      STACK_ID,
      { via: 'cli' },
      'cli',
    );
    expect(made).toMatchObject({
      id: INSTANCE,
      name: 'Shop (c0d3x1)',
      created: true,
      originKey: null,
      addresses: null,
      waitingForRoom: false,
    });
    expect(admission.asked[0]).toMatchObject({
      origin: { via: 'cli' },
      clusterId: 'c1',
    });
    instance.originKey = 'job-1';
    const again = await api.create(
      USER,
      projectId,
      STACK_ID,
      { originKey: 'job-1' },
      'api',
    );
    expect(again).toMatchObject({ created: false, originKey: 'job-1' });
    expect(admission.asked).toHaveLength(1);
  });

  it('is listed without those removed, unless asked for', async () => {
    const { api, projectId, instance, view, access } = await world();
    const ids = async (includeRemoved?: boolean) =>
      (await api.list(USER, projectId, STACK_ID, { includeRemoved })).map(
        (i) => i.id,
      );
    expect(await ids()).toEqual([INSTANCE]);
    instance.state = S.REMOVED;
    expect(await ids()).toEqual([]);
    expect(await ids(true)).toEqual([INSTANCE]);
    access.refuses.add('read');
    expect(await ids(true)).toEqual([]);
    view.saved = false;
    expect(await ids(true)).toEqual([]);
  });

  it('shows how far it is, how long it may still last and never what is sealed', async () => {
    const { api, projectId, instance, executor } = await world();
    await executor.advance(INSTANCE);
    const shown = await api.get(USER, projectId, INSTANCE);
    expect(shown).toMatchObject({
      state: 'preparing',
      attempt: { status: 'IN_PROGRESS' },
      latestExpiry: new Date(instance.createdAt.getTime() + 14 * 24 * HOUR),
    });
    expect(shown.components).toHaveLength(4);
    expect(JSON.stringify(shown)).not.toMatch(/sealed|i-shop-/);
    instance.origin = {
      via: 'pull_request',
      pullRequest: { repository: 'acme/shop', number: 9, fork: true },
    };
    expect((await api.get(USER, projectId, INSTANCE)).latestExpiry).toEqual(
      new Date(instance.createdAt.getTime() + 24 * HOUR),
    );
  });

  it('says where it answers only once something does', async () => {
    const { api, projectId, instance, published } = await world();
    const shown = async () =>
      (await api.get(USER, projectId, INSTANCE)).addresses;
    expect(await shown()).toBeNull();
    instance.addresses = { 'shop.example.com': 'web-1.lab.example.org' };
    expect(await shown()).toBeNull();
    const answers = [
      { component: 'web', url: 'https://web-1.lab.example.org' },
    ];
    published.set(INSTANCE, answers);
    expect(await shown()).toEqual(answers);
    published.clear();
    instance.addresses = {};
    expect(await shown()).toEqual([]);
    instance.addresses = { 'shop.example.com': 'web-1.lab.example.org' };
    instance.state = S.REMOVED;
    expect(await shown()).toEqual([]);
  });

  it('changes one thing at a time', async () => {
    const { api, projectId, instance, digest } = await world();
    const versions = [
      { component: 'api', from: 'artifact' as const, ref: digest('a') },
    ];
    const expiresAt = new Date(Date.now() + 100 * HOUR);
    const change = (dto: object) =>
      codeOf(api.update(USER, projectId, INSTANCE, dto));
    expect(await change({})).toBe(400);
    expect(await change({ versions, expiresAt })).toBe(400);
    expect(await change({ expiresAt, dataChecked: true })).toBe(400);
    expect(await change({ expiresAt, saveData: true })).toBe(400);
    expect(instance.generation).toBe(1);

    await api.update(USER, projectId, INSTANCE, { expiresAt });
    expect(instance).toMatchObject({ expiresAt, generation: 1 });
    const changed = await api.update(USER, projectId, INSTANCE, { versions });
    expect(instance.generation).toBe(2);
    expect(changed.versions).toEqual([
      {
        component: 'api',
        commit: null,
        from: 'artifact',
        ref: digest('a'),
        digest: digest('a'),
      },
    ]);
  });

  it('makes its data again when asked, and goes back only to what was saved', async () => {
    const { api, projectId, instance } = await world();
    instance.state = S.PREPARING;
    expect(await codeOf(api.recreateData(USER, projectId, INSTANCE))).toBe(
      'STACK_INSTANCE_BUSY',
    );
    instance.state = S.NEEDS_CHECK;
    expect(await codeOf(api.restoreSavedData(USER, projectId, INSTANCE))).toBe(
      'STACK_INSTANCE_NOTHING_SAVED',
    );
    const again = await api.recreateData(USER, projectId, INSTANCE);
    expect(again.data).toEqual({
      steps: [],
      savedAt: null,
      saveMinutes: null,
      restoreMinutes: null,
      notKept: [
        'What was written in "mail" is shared with others. It is not saved, and stays as it is.',
        expect.stringMatching(/^What was done at services outside.*STRIPE_KEY/),
      ],
      notes: [],
    });
    expect(instance.generation).toBe(2);
    expect(JSON.stringify(again)).not.toContain('dataWanted');
  });

  it('starts again on data that may be half changed only when a person vouches for it', async () => {
    const { api, projectId, instance } = await world();
    instance.state = S.NEEDS_CHECK;
    expect(await codeOf(api.retry(USER, projectId, INSTANCE))).toBe(
      'STACK_INSTANCE_DATA_UNCERTAIN',
    );
    await api.retry(USER, projectId, INSTANCE, true);
    expect(instance).toMatchObject({ state: S.PREPARING, generation: 2 });
    expect(instance.dataCheckedAt).toBeInstanceOf(Date);
  });

  it('does not run what failed once more while a newer commit waits for a look at the data', async () => {
    const w = await world();
    const { api, projectId, instance } = w;
    Object.assign(instance, {
      state: S.NEEDS_CHECK,
      originKey: 'pull-request:42:7',
      versions: [
        {
          component: 'api',
          from: 'pull_request',
          ref: '7',
          commit: 'a'.repeat(40),
        },
      ],
    });
    const row = {
      open: true,
      number: 7,
      headSha: 'b'.repeat(40),
      settledSha: 'a'.repeat(40),
      wantedAs: null as string | null,
    };
    const stack = { previews: { update: true } };
    const asked: object[] = [];
    Object.assign(w.repositories.get(StackInstanceEntity), {
      manager: {
        find: async () => [] as object[],
        query: async () => [] as object[],
        findOne: async (entity: unknown, { where }: { where: object }) => {
          if (entity === StackEntity) return stack;
          if (entity === StackInstanceEntity) return instance;
          asked.push(where);
          return row;
        },
      },
    });
    const tries = () => codeOf(api.retry(USER, projectId, INSTANCE, true));
    const NEWER = 'STACK_INSTANCE_NEWER_COMMIT';
    expect(await tries()).toBe(NEWER);
    expect(asked).toEqual([
      {
        stackId: instance.stackId,
        githubRepositoryId: '42',
        number: 7,
      },
    ]);
    // Also while a person has asked for it and it is being built, whatever the settings are.
    stack.previews.update = false;
    row.wantedAs = 'asked';
    expect(await tries()).toBe(NEWER);
    expect(instance.generation).toBe(1);
    const again = async () => {
      Object.assign(instance, { state: S.NEEDS_CHECK, generation: 1 });
      await api.retry(USER, projectId, INSTANCE, true);
      expect(instance).toMatchObject({ state: S.PREPARING, generation: 2 });
    };
    // Nothing brings it there by itself, so nothing waits.
    row.wantedAs = null;
    await again();
    stack.previews.update = true;
    instance.realData = { generation: 1 } as never;
    await again();
    instance.realData = null;
    row.open = false;
    await again();
    row.open = true;
    row.settledSha = row.headSha;
    await again();
    row.settledSha = null;
    // Only trying again makes data whole that was on its way out.
    instance.data = { begun: { generation: 1 } } as never;
    await again();
    instance.data = null;
    row.headSha = 'a'.repeat(40);
    await again();
  });

  it('says what goes with it without the names of the platform', async () => {
    const { api, projectId } = await world();
    const preview = await api.removalPreview(USER, projectId, INSTANCE);
    expect(preview.volumes).toEqual([
      { name: 'data', applicationName: 'postgres', sizeLabel: '10 GiB' },
    ]);
    expect(preview.dataWarning).toMatch(/cannot be undone/);
  });

  it('says before anybody confirms what a last backup would keep, or why there is none', async () => {
    const { api, projectId, lastBackups } = await world();
    const { plan } = lastBackups;
    plan.of = [{ applicationId: 'db', name: 'db', destination: 'Backups' }];
    plan.notKept = ['The data of "api".'];
    const of = async () =>
      (await api.removalPreview(USER, projectId, INSTANCE, 'key-1')).lastBackup;
    expect(await of()).toEqual({
      possible: true,
      reason: null,
      databases: [{ name: 'db', destination: 'Backups' }],
      notKept: ['The data of "api".'],
      keptUntil: plan.keptUntil,
    });
    expect(lastBackups.whose).toEqual([
      { by: REQUESTER, keyId: 'key-1', user: USER },
    ]);
    plan.whyNot = { kind: 'other', reason: 'There is no storage.' };
    expect(await of()).toMatchObject({
      possible: false,
      reason: 'There is no storage.',
    });
  });

  it('says what its removal waits for, and nothing of how it is done', async () => {
    const { api, projectId, instance, lastBackups } = await world();
    lastBackups.plan.of = [
      { applicationId: 'db', name: 'db', destination: 'Backups' },
    ];
    const asked = { lastBackup: true };
    expect(await api.remove(USER, projectId, INSTANCE, asked)).toMatchObject({
      state: S.REMOVING,
      lastBackup: {
        state: 'going',
        databases: [{ name: 'db', destination: 'Backups', stored: false }],
        automatic: false,
      },
    });
    instance.state = S.REMOVAL_BLOCKED;
    instance.data = {
      lastBackup: {
        asked: instance.dataWanted.lastBackup.at,
        of: { db: { id: 'art-1', label: 'secret-label' } },
        gaveUp: 'Three times.',
      },
    } as never;
    const [shown] = await api.list(USER, projectId, STACK_ID);
    expect(shown.lastBackup).toMatchObject({
      state: 'blocked',
      reason: expect.stringMatching(/^Three times\. Ask for the removal again/),
    });
    expect(JSON.stringify(shown)).not.toContain('secret-label');
  });

  it('wakes one that sleeps past its end, and says before that it will', async () => {
    const { api, projectId, instance, lastBackups, admission } = await world();
    lastBackups.plan.whyNot = { kind: 'asleep', reason: 'It is asleep.' };
    const removal = { lastBackup: true };
    const remove = () => api.remove(USER, projectId, INSTANCE, removal);
    Object.assign(instance, {
      state: S.ASLEEP,
      asleep: { since: '', by: 'idle', copies: {}, down: true },
    });
    const planned = async () =>
      (await api.removalPreview(USER, projectId, INSTANCE)).lastBackup;
    expect(await planned()).toMatchObject({ possible: false });
    expect(await codeOf(remove())).toBe('LAST_BACKUP_NOT_POSSIBLE');

    instance.expiresAt = new Date(Date.now() - HOUR);
    instance.asleep = {
      ...instance.asleep,
      forLastBackup: { at: new Date().toISOString(), reason: 'No room.' },
    };
    expect(await planned()).toMatchObject({
      possible: true,
      reason: expect.stringContaining('woken first'),
    });
    admission.room = false;
    expect(await codeOf(remove())).not.toBe('no refusal');
    expect(instance.state).toBe(S.ASLEEP);
    admission.room = true;
    expect((await remove()).lastBackup).toMatchObject({ state: 'waking' });
    expect(instance.state).toBe(S.PREPARING);
  });

  it('is given up only inside the project of the route', async () => {
    const { api, projectId } = await world();
    expect(await codeOf(api.abandon(USER, PROJECT_B, INSTANCE))).toBe(404);
    expect(await api.abandon(USER, projectId, INSTANCE)).toMatchObject({
      state: S.ABANDONED,
      latestExpiry: null,
    });
  });
});

describe('who may do what with an instance', () => {
  /** The rules on access are the real ones; what comes after them only says it was reached. */
  const asked = (role: string | null, project = 'shop') => {
    const w = stackWorld(role ? [grant({ project }, role)] : []);
    const [stack] = [
      { id: STACK_ID, projectId: PROJECT_A, clusterId: 'c1', name: 'Shop' },
    ];
    w.stacks.rows.push({
      ...stack,
      slug: 'shop',
      sharedDependencies: [],
      deletedAt: null,
    } as never);
    w.instances.rows.push({
      id: INSTANCE,
      code: 'c0d3x1',
      originKey: 'c0d3x1',
      origin: { via: 'api' },
      stackId: STACK_ID,
      projectId: PROJECT_A,
      clusterId: 'c1',
      state: S.READY,
      versions: [],
      remains: [],
      createdAt: new Date(),
      requestedBy: null,
    } as never);
    const reached = (what: string) => async () => {
      throw new Error(`reached ${what}`);
    };
    const repository = new StackInstancesRepository(w.instances as never);
    Object.assign(repository, {
      requestRemoval: reached('removal'),
      sealedOf: async () => ({}),
    });
    const admission = {
      extend: reached('extend'),
      limitsOf: async () => DEFAULT_INSTANCE_LIMITS,
    } as never;
    const work = new InstanceWorkRepository(w.instances as never);
    const instances = wireStackInstances(
      repository,
      work,
      admission,
      { openForCopy: reached('create') } as never,
      {} as never,
      w.access,
      { latest: async () => null } as never,
      {} as never,
      {} as never,
      {} as never,
      w.apps as never,
      NOT_COPIED,
      {} as never,
      { removeWith: reached('delete') } as never,
      {} as never,
    );
    const api = wireInstanceRequests(
      instances,
      work,
      w.service,
      {} as never,
      { published: async () => new Map() } as never,
      admission,
      w.access,
      { preview: reached('preview') } as never,
      { abandon: reached('abandon') } as never,
      new InstanceSleepService(
        instances,
        repository,
        { fallAsleep: reached('sleep') } as never,
        work,
        admission,
        {} as never,
        w.apps as never,
        { findOne: async () => null } as never,
      ),
      w.instances as never,
      w.apps as never,
      AS_ASKED as never,
      {} as never,
      repository,
      NOT_COPIED,
      {} as never,
      { plan: reached('last backup') } as never,
      {} as never,
    );
    return async (user = BOB, projectId = PROJECT_A) => {
      const later = { expiresAt: new Date(Date.now() + HOUR) };
      const at = [user, projectId, INSTANCE] as const;
      const [list, get, preview, create, extend, retry, sleep, wake, remove] =
        await Promise.all(
          [
            api.list(user, projectId, STACK_ID),
            api.get(...at),
            api.removalPreview(...at),
            api.create(user, projectId, STACK_ID, {}, 'api'),
            api.update(...at, later),
            api.retry(...at),
            api.sleep(...at),
            api.wake(...at),
            api.remove(...at),
          ].map(codeOf),
        );
      return {
        list,
        get,
        preview,
        create,
        extend,
        retry,
        sleep,
        wake,
        remove,
      };
    };
  };
  const all = (answer: unknown) => ({
    list: answer,
    get: answer,
    preview: answer,
    create: answer,
    extend: answer,
    retry: answer,
    sleep: answer,
    wake: answer,
    remove: answer,
  });

  it('nobody from outside the project, even with everything in another one', async () => {
    expect(await asked(null)()).toEqual({
      ...all(403),
      get: 404,
      preview: 404,
      extend: 404,
      retry: 404,
      sleep: 404,
      wake: 404,
    });
    expect(await asked(IAM_ROLE.MAINTAINER, 'billing')()).toMatchObject({
      list: 403,
      get: 404,
      create: 403,
      remove: 403,
    });
    expect(await asked(IAM_ROLE.MAINTAINER)(BOB, PROJECT_B)).toMatchObject({
      get: 404,
      extend: 404,
      remove: 404,
    });
  });

  it('a reader looks, and changes nothing', async () => {
    expect(await asked(IAM_ROLE.VIEWER)()).toEqual({
      ...all(403),
      list: 'no refusal',
      get: 'no refusal',
      preview: 'reached preview',
    });
  });

  it('a key limited to instances does all of it, with the permissions of who made it', async () => {
    const everything = {
      list: 'no refusal',
      get: 'no refusal',
      preview: 'reached preview',
      create: 'reached create',
      extend: 'reached extend',
      retry: 'STACK_INSTANCE_BUSY',
      sleep: 'reached sleep',
      wake: 'no refusal',
      remove: 'reached removal',
    };
    const limited = { ...ADMIN, temporaryInstancesOnly: true } as never;
    expect(await asked(null)(limited)).toEqual(everything);
    expect(await asked(IAM_ROLE.MAINTAINER)()).toEqual(everything);
    const elsewhere = { ...ADMIN, projectIds: [PROJECT_B] } as never;
    expect(await asked(null)(elsewhere)).toMatchObject({
      get: 404,
      create: 'CREDENTIAL_APPLICATION_CEILING',
      extend: 404,
      remove: 'CREDENTIAL_APPLICATION_CEILING',
    });
  });
});
