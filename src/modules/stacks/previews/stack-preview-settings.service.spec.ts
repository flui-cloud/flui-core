jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { DATA_IN_DOUBT } from './preview-stops.core';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { notBuiltHere } from '../../preview-builds/preview-errors';
import {
  ANNA,
  BRUNO,
  CLUSTER,
  SHOP,
  previewsWorld,
} from '../testing/previews-world';
import { wirePreviewSettings } from '../testing/wire-previews';
import type { SavedStackPreviewsDto } from '../dto/stack-previews-plan.dto';
import { STACK_CHANGING_CODE, stackConflict } from '../stack-errors';
import { PREVIEW_NOTE_CODES } from './preview-notes.core';
import { PreviewPlaceService } from './preview-place.service';
import { StackPreviewSettings, previewKey } from './stack-previews.core';

type Said = 'notes' | 'noted';
const P = 'p1';
/** Signed in, and nobody Flui has on record. */
const GHOST = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const as = (userId: string) => ({ userId }) as never;

function withACodeEach<T extends Pick<SavedStackPreviewsDto, Said>>(
  said: T,
): T {
  expect(said.noted.map((n) => n.message)).toEqual(said.notes);
  for (const { code } of said.noted) expect(PREVIEW_NOTE_CODES).toContain(code);
  return said;
}

function world(settings: Partial<StackPreviewSettings> | null = null) {
  const w = previewsWorld(settings);
  const site = w.workflows.rows.findIndex((r) => r.applicationId === 'site');
  w.workflows.rows.splice(site, 1);
  const done: string[] = [];
  const facts = {
    saved: true,
    partial: false,
    mayChange: true,
    isolated: true as boolean | Error,
    status: 'ready',
    github: true,
    /** A cluster whose instances are not for the caller to read. */
    unread: '',
    noLastBackup: null as string | null,
    /** What becomes of the data in one, by its id. Backed up as the settings say when it is not here. */
    foreseen: {} as Record<string, object | null> | Error,
  };
  const answers = () => {
    if (!facts.github) throw new GithubUnansweredError('GitHub is away');
  };
  const file = (id: string) => ({
    repository: id === 'site' ? 'acme/site' : 'acme/shop',
    branch: 'main',
    path: `.github/workflows/preview-flui-${id}.yml`,
    secrets: [`FLUI_PREVIEW_KEY_${id.toUpperCase()}`],
    packages: [] as string[],
  });
  const has = (id: string) =>
    w.workflows.rows.some((r) => r.applicationId === id);
  const asked: object[] = [];
  const foreseen: Array<{ id: string; due: Date; previews: any }> = [];
  const service = wirePreviewSettings(
    w.stacks as never,
    w.rows as never,
    w.instances as never,
    w.apps as never,
    {
      get: async () => ({
        id: SHOP,
        saved: facts.saved,
        partial: facts.partial,
        components: [
          {
            applications: w.apps.rows
              .filter((a) => !facts.partial || a.id === 'site')
              .map((a) => ({ id: a.id })),
          },
        ],
      }),
      changeable: async () => (facts.mayChange ? new Set() : null),
    } as never,
    {
      assertCanOnInstance: async ({ userId }: any) => {
        if (userId === 'nobody') throw new ForbiddenException();
      },
      assertCanCreate: async () => undefined,
      canOnInstance: async ({ userId }: any, act: string, target: any) =>
        w.allowed.has(userId) &&
        !(act === 'read' && target.clusterId === facts.unread),
      assertCan: async (_: unknown, permission: string, app: any) => {
        done.push(`${permission} on ${app.id}`);
      },
    } as never,
    w.people,
    { limitsOf: async () => ({ maxHours: 72 }) } as never,
    new PreviewPlaceService(
      {
        findOne: async ({ where }: any) =>
          where.id === 'nowhere'
            ? null
            : { id: where.id, name: 'Prod', status: facts.status },
      } as never,
      {
        isIsolated: async () => {
          if (facts.isolated instanceof Error) throw facts.isolated;
          return facts.isolated;
        },
      } as never,
      { decrypt: () => 'kubeconfig' } as never,
      {} as never,
      {} as never,
    ),
    {
      plan: async (id: string) => {
        answers();
        return { ...file(id), workflowYaml: `name: ${id}` };
      },
      install: async (id: string, choice: object) => {
        answers();
        done.push(`install ${id} ${JSON.stringify(choice)}`);
        if (!has(id)) {
          w.workflows.rows.push({
            applicationId: id,
            githubRepositoryId: '43',
          });
        }
        return { ...file(id), pullRequestUrl: 'https://github.test/pull/9' };
      },
      remove: async (id: string) => {
        done.push(`remove ${id}`);
        w.workflows.rows.splice(
          w.workflows.rows.findIndex((r) => r.applicationId === id),
          1,
        );
        return { removed: true, left: null };
      },
      leftovers: async (id: string) => (has(id) ? file(id) : null),
      subject: async (id: string) => {
        if (id === 'web') throw notBuiltHere('web', 'it is an image.');
        const { workflowMissing } = jest.requireActual(
          '../../preview-builds/preview-errors',
        );
        if (!has(id)) throw workflowMissing(id, 'no workflow.');
        return { repository: { repositoryFullName: file(id).repository } };
      },
    } as never,
    w.pullRequests,
    w.previews,
    w.copies,
    {
      whyNotOf: async (stackId: string, whose: object) => {
        asked.push({ stackId, ...whose });
        return facts.noLastBackup;
      },
    } as never,
    {
      foresee: async (id: string, due: Date, previews: object) => {
        foreseen.push({ id, due, previews: { ...previews } });
        if (facts.foreseen instanceof Error) throw facts.foreseen;
        const { lastBackup } = previews as StackPreviewSettings;
        return id in facts.foreseen
          ? facts.foreseen[id]
          : { backedUp: !!lastBackup, because: null, stays: false };
      },
    } as never,
  );
  const set = async (dto: object, user = ANNA) =>
    withACodeEach(await service.set(as(user), P, SHOP, dto as never));
  const plan = async (dto: object, user = ANNA) =>
    withACodeEach(await service.plan(as(user), P, SHOP, dto as never));
  return { ...w, service, facts, done, asked, foreseen, set, plan };
}
const codeOf = (asked: Promise<unknown>) =>
  asked.then(
    () => 'done',
    (e: HttpException) => {
      const said = e.getResponse() as { code?: string };
      return said.code ?? e.getStatus();
    },
  );

describe('what is shown', () => {
  it('is all off for a stack nobody set up, with what could be built', async () => {
    const w = world();
    expect(await w.service.get(as(BRUNO), P, SHOP)).toEqual({
      forks: null,
      create: false,
      update: false,
      remove: false,
      recreate: false,
      comment: false,
      hours: null,
      removeAfterHours: null,
      onForcePush: 'keep',
      lastBackup: false,
      clusterId: null,
      actsAs: null,
      problem: null,
      components: [
        {
          applicationId: 'api',
          component: 'api',
          workflow: 'installed',
          repository: 'acme/shop',
          reason: null,
        },
        {
          applicationId: 'site',
          component: 'site',
          workflow: 'missing',
          repository: null,
          reason: expect.any(String),
        },
        {
          applicationId: 'web',
          component: 'web',
          workflow: 'not_possible',
          repository: null,
          reason: expect.any(String),
        },
      ],
      pullRequests: [],
    });
    expect(w.github.shop.asked).toEqual([]);
  });

  it('says why nothing is made when whoever turned it on is gone', async () => {
    const w = world({ create: true });
    expect((await w.service.get(as(BRUNO), P, SHOP)).problem).toBeNull();
    w.allowed.delete(ANNA);
    expect((await w.service.get(as(BRUNO), P, SHOP)).problem).toMatch(
      /may no longer do it here/,
    );
    w.users.rows[0].blockedAt = new Date();
    expect((await w.service.get(as(BRUNO), P, SHOP)).problem).toMatch(
      /removed or blocked/,
    );
  });

  it('follows a pull request from its build to its end', async () => {
    const w = world({ create: true, remove: true });
    const now = async () =>
      (await w.service.get(as(ANNA), P, SHOP)).pullRequests.map((p) => [
        p.number,
        p.state,
        !!p.instanceId,
      ]);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    expect(await now()).toEqual([[1, 'building', false]]);
    await w.builtNow();
    expect(await now()).toEqual([[1, 'watched', true]]);
    w.github.shop.close(1);
    await w.rounds.run();
    expect(await now()).toEqual([[1, 'closed', false]]);
  });

  it('keeps the pull requests of applications one may not read out', async () => {
    const w = world({ create: true });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    w.facts.partial = true;
    expect((await w.service.get(as(BRUNO), P, SHOP)).pullRequests).toEqual([]);
  });
});

describe('a repository Flui no longer hears of', () => {
  const orphan = async () => {
    const w = world({ create: true, update: true, remove: true });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    await w.rounds.run();
    return w;
  };
  const LEFT = /#1 of acme\/shop has an instance.*goes away by itself on 2027/;

  it('is told of before and after it is left, with what becomes of the instance', async () => {
    const w = await orphan();
    const off = { takeAway: ['api', 'web'] };
    expect((await w.plan(off)).notes).toContainEqual(
      expect.stringMatching(LEFT),
    );
    expect((await w.set(off)).noted).toEqual([
      { code: 'left_behind', message: expect.stringMatching(LEFT) },
    ]);
    w.github.shop.close(1);
    await w.rounds.run();
    const [row] = (await w.service.get(as(ANNA), P, SHOP)).pullRequests;
    expect(row).toMatchObject({
      fork: false,
      state: 'not_followed',
      note: expect.stringMatching(/when it is closed.*goes away by itself/),
      instanceId: w.live()[0].id,
    });
    expect((await w.set({ setUp: ['site'] })).notes).toHaveLength(1);
  });

  it('is not told of while another application there is still set up', async () => {
    const w = await orphan();
    expect((await w.set({ create: true, takeAway: ['web'] })).notes).toEqual(
      [],
    );
  });
});

describe('a repository GitHub no longer answers for', () => {
  it('is named in the problem until it does again', async () => {
    const w = world({ create: true });
    const problem = async (partial = false) => {
      w.facts.partial = partial;
      return (await w.service.get(as(ANNA), P, SHOP)).problem;
    };
    w.github.shop.fails.set('pulls.list', 401);
    await w.rounds.run();
    expect(await problem()).toMatch(/acme\/shop.*Connect GitHub again/s);
    // Not to somebody who may not read the applications of it.
    expect(await problem(true)).toBeNull();
    w.github.shop.fails.clear();
    await w.rounds.run();
    expect(await problem()).toBeNull();
  });
});

describe('what saving would do', () => {
  it('says what becomes of the data and who can open the addresses', async () => {
    const w = world();
    const notes = async (dto: object) => (await w.plan(dto)).notes.join(' ');
    const on = { create: true, comment: true };
    expect(await notes(on)).toContain(
      'made from now on ask to sign in; one made before keeps',
    );
    expect(await notes(on)).not.toContain('thrown away');
    w.stack.instanceDefaults = { signIn: false };
    expect(await notes({ ...on, onForcePush: 'recreate' })).toMatch(
      /Anybody can open those.*thrown away and made again/s,
    );
  });

  it.each([{ create: true }, { recreate: true }])(
    'says with %j that anybody can open the instances, before and after saving, also without comments',
    async (on) => {
      const w = world();
      const open = /Anybody who has an address of an instance can open it/;
      const notes = async () => [
        (await w.plan(on)).notes.join(' '),
        (await w.set(on)).notes.join(' '),
      ];
      for (const said of await notes()) expect(said).not.toMatch(open);
      w.stack.instanceDefaults = { signIn: false };
      for (const said of await notes()) expect(said).toMatch(open);
      expect((await w.plan({ remove: true })).notes.join()).not.toMatch(open);
      w.rehearsal.shared = [{ name: 'mail' }];
      for (const said of await notes()) {
        expect(said).not.toMatch(open);
        expect(said).toMatch(/ask for a sign-in.*"mail" of the original/);
      }
      expect((await w.plan({ ...on, comment: true })).notes.join()).toContain(
        'made from now on ask to sign in; one made before keeps',
      );
    },
  );

  it('says of the addresses in the comments what becomes of those asked for by hand', async () => {
    const w = world();
    const on = { update: true, comment: true };
    const said = async (dto: object = on) =>
      (await w.plan(dto)).noted
        .map((n) => n.code)
        .filter((code) => /comments|open|original/.test(code));
    w.rehearsal.shared = [{ name: 'mail' }];
    expect(await said()).toEqual(['comments_readable']);
    expect(w.rehearsal.asked).toEqual([]);
    w.stack.instanceDefaults = { signIn: false };
    expect(await said()).toEqual(['comments_readable']);
    expect(await said({ update: true })).toEqual([]);
    expect(w.rehearsal.asked).toHaveLength(1);
    expect(await said({ ...on, create: true })).toEqual([
      'uses_original',
      'comments_readable',
    ]);
    expect(w.rehearsal.asked).toHaveLength(2);
    w.rehearsal.shared = [];
    expect(await said()).toEqual(['comments_open']);
    // Nobody who may not copy the stack is refused its plan for that.
    w.facts.partial = true;
    w.rehearsal.asked.length = 0;
    expect(await said()).toEqual(['comments_open']);
    expect(w.rehearsal.asked).toEqual([]);
  });

  it('keeps what is chosen for a history that is rewritten', async () => {
    const w = world();
    await w.set({ create: true, onForcePush: 'recreate' });
    expect(w.stack.previews).toMatchObject({ onForcePush: 'recreate' });
    expect(await w.service.get(as(ANNA), P, SHOP)).toMatchObject({
      onForcePush: 'recreate',
    });
    await w.set({ create: true });
    expect('onForcePush' in w.stack.previews).toBe(false);
  });

  it('lists by name what whoever opens a pull request can read', async () => {
    const w = world();
    w.rehearsal.copiedAsIs = [{ component: 'api', variable: 'PARTNER_LOGIN' }];
    w.rehearsal.toConfirm = [
      {
        component: 'api',
        field: 'variable PARTNER_URL',
        variable: 'PARTNER_URL',
        required: false,
      },
    ];
    w.rehearsal.needed = [
      { component: 'api', variable: 'STRIPE_KEY', why: 'secret' },
    ];
    const said = await w.plan({ create: true });
    expect(said).toMatchObject({
      copiedAsIs: w.rehearsal.copiedAsIs,
      toConfirm: w.rehearsal.toConfirm,
      needed: [
        {
          component: 'api',
          variable: 'STRIPE_KEY',
          reason: expect.any(String),
        },
      ],
      blocked: [],
    });
    expect(said.notes.join(' ')).toMatch(
      /open a pull request.*read the values/,
    );
  });

  it('is refused when no instance could be made of the stack as it is', async () => {
    const w = world();
    w.rehearsal.refused = [
      { component: 'api', field: 'variable X', reason: 'It cannot be read.' },
    ];
    expect((await w.plan({ create: true })).blocked).toEqual([
      {
        code: 'STACK_COPY_REFUSED',
        message: expect.stringMatching(/It cannot be read/),
      },
    ]);
    expect(await codeOf(w.set({ create: true }))).toBe('STACK_COPY_REFUSED');
    expect(await codeOf(w.set({ remove: true }))).toBe('done');
  });

  it('says it could not tell what an instance would be while the stack changes, and saves', async () => {
    const w = world();
    jest
      .spyOn(w.copies, 'rehearse')
      .mockRejectedValue(stackConflict(STACK_CHANGING_CODE, 'It is changing.'));
    const said = {
      code: 'not_checked',
      message: expect.stringMatching(/could not check now.*It is changing\./),
    };
    const plan = await w.plan({ create: true });
    expect(plan).toMatchObject({ blocked: [], copiedAsIs: [] });
    expect(plan.noted).toContainEqual(said);
    expect((await w.set({ create: true })).noted).toEqual([said]);
  });

  it('names each file and secret, and changes nothing', async () => {
    const w = world();
    const said = await w.plan({
      create: true,
      setUp: ['site'],
      takeAway: ['api'],
    });
    expect(said).toMatchObject({
      create: true,
      actsAs: ANNA,
      adds: [
        {
          component: 'site',
          repository: 'acme/site',
          branch: 'main',
          path: '.github/workflows/preview-flui-site.yml',
          secrets: ['FLUI_PREVIEW_KEY_SITE'],
          workflowYaml: 'name: site',
        },
      ],
      takesAway: [{ component: 'api', workflowYaml: null }],
      blocked: [],
    });
    expect(w.stack.previews).toBeNull();
    expect(w.done.filter((d) => /install|remove/.test(d))).toEqual([]);
  });

  it('says all that stands in the way at once', async () => {
    const w = world();
    w.workflows.rows.length = 0;
    w.facts.isolated = false;
    const { blocked } = await w.plan({ create: true, hours: 100 }, GHOST);
    expect(blocked.map((b) => b.code)).toEqual([
      'PREVIEWS_NEED_A_PERSON',
      'STACK_INSTANCE_TOO_LONG',
      'STACK_INSTANCE_NOT_ISOLATED',
      'PREVIEWS_NOT_SET_UP',
    ]);
  });
});

describe('saving', () => {
  it('sets the repositories up first, then turns it on in the name of who asks', async () => {
    const w = world();
    const saved = await w.set({
      create: true,
      hours: 24,
      clusterId: 'c2',
      setUp: ['site'],
      delivery: 'pull-request',
    });
    expect(w.done).toEqual([
      'app:deploy on site',
      'install site {"delivery":"pull-request"}',
    ]);
    expect(saved.changed).toEqual([
      {
        component: 'site',
        pullRequestUrl: 'https://github.test/pull/9',
        left: [],
      },
    ]);
    expect(w.stack.previews).toEqual({
      create: true,
      update: false,
      remove: false,
      recreate: false,
      comment: false,
      hours: 24,
      removeAfterHours: null,
      lastBackup: false,
      clusterId: 'c2',
      by: ANNA,
      since: expect.any(String),
    });
  });

  it('counts from after the repositories were set up', async () => {
    const w = world();
    const { install } = (w.service as any).workflows;
    let done = 0;
    (w.service as any).workflows.install = async (...asked: unknown[]) => {
      const answer = await install(...asked);
      await new Promise((resolve) => setTimeout(resolve, 15));
      done = Date.now();
      return answer;
    };
    await w.set({ create: true, setUp: ['site'] });
    expect(new Date(w.stack.previews.since).getTime()).toBeGreaterThanOrEqual(
      done,
    );
  });

  it('turns nothing on when a repository could not be set up', async () => {
    const w = world();
    w.facts.github = false;
    expect(await codeOf(w.set({ create: true, setUp: ['site'] }))).toBe(
      'PREVIEW_GITHUB_SILENT',
    );
    expect(w.stack.previews).toBeNull();
  });

  it.each([
    ['who may not change the stack', { mayChange: false }, {}, 403],
    ['a stack that is not saved', { saved: false }, {}, 'STACK_NOT_SAVED'],
    [
      'a cluster whose servers are not kept apart',
      { isolated: false },
      {},
      'STACK_INSTANCE_NOT_ISOLATED',
    ],
    [
      'a cluster that does not answer',
      { isolated: new Error('x') },
      {},
      'STACK_INSTANCE_CLUSTER',
    ],
    [
      'a cluster that is not ready',
      { status: 'error' },
      {},
      'STACK_INSTANCE_CLUSTER',
    ],
    [
      'a cluster there is not',
      {},
      { clusterId: 'nowhere' },
      'STACK_INSTANCE_CLUSTER',
    ],
    ['too long', {}, { hours: 73 }, 'STACK_INSTANCE_TOO_LONG'],
    ['a component there is not', {}, { setUp: ['nope'] }, 400],
    ['one both ways', {}, { setUp: ['api'], takeAway: ['api'] }, 400],
    [
      'nothing left to build',
      {},
      { takeAway: ['api', 'web'] },
      'PREVIEWS_NOT_SET_UP',
    ],
  ])('is refused for %s, and nothing changes', async (_, facts, dto, code) => {
    const w = world();
    Object.assign(w.facts, facts);
    expect(await codeOf(w.set({ create: true, ...dto }))).toBe(code);
    expect(w.stack.previews).toBeNull();
    expect(w.done.filter((d) => /install|remove/.test(d))).toEqual([]);
  });

  it('is refused for one who may now, and not as Flui knows them', async () => {
    const w = world();
    w.allowed.delete(ANNA);
    expect(await codeOf(w.set({ create: true }))).toBe(
      'PREVIEWS_NEED_A_PERSON',
    );
    expect(await codeOf(w.set({ create: true }, 'nobody'))).toBe(403);
  });

  it('can always turn it all off, also where it could not be turned on', async () => {
    const w = world({ create: true });
    w.facts.isolated = false;
    w.allowed.clear();
    await w.set({});
    expect(w.stack.previews).toMatchObject({ create: false, by: null });
  });

  it('leaves what is open today alone when creating is turned on, until its next commit', async () => {
    const w = world({ update: true });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rows.save(
      w.rows.create({
        stackId: SHOP,
        githubRepositoryId: '42',
        repositoryFullName: 'acme/shop',
        number: 1,
        open: true,
        headSha: w.github.shop.pulls.get(1).sha,
      }),
    );
    await w.set({ create: true });
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(0);
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
  });

  it('looks again at once at what was waiting', async () => {
    const w = world({ create: true });
    w.limit.blocked = [{ code: 'STACK_INSTANCE_LIMIT', message: 'full' }];
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    w.limit.blocked = [];
    await w.set({ create: true });
    await w.rounds.run();
    expect(w.github.shop.runs).toHaveLength(1);
  });
});

describe('a last backup before what Flui removes by itself', () => {
  const ON = { create: true, setUp: ['api'] };

  it('is off until it is asked for, and stays while anything is on', async () => {
    const w = world();
    expect(await w.set(ON)).toMatchObject({ lastBackup: false });
    expect(w.asked).toEqual([]);
    const plan = await w.plan({ ...ON, lastBackup: true });
    expect(plan.lastBackup).toBe(true);
    expect(plan.notes.join()).toMatch(/PostgreSQL and MariaDB.*30 days/s);
    expect(w.asked).toEqual([{ stackId: SHOP, user: as(ANNA), by: ANNA }]);
    await w.set({ ...ON, lastBackup: true });
    expect(await w.set({ ...ON, comment: true })).toMatchObject({
      lastBackup: true,
    });
    expect(await w.set({ ...ON, lastBackup: false })).toMatchObject({
      lastBackup: false,
    });
    await w.set({ ...ON, lastBackup: true });
    await w.set({});
    expect(w.stack.previews.lastBackup).toBe(false);
    expect(await codeOf(w.set({ lastBackup: true }))).toBe(400);
  });

  it('is refused when none can be made, and only said once it was set', async () => {
    const w = world();
    w.facts.noLastBackup = '"db" has no storage.';
    const asked = { ...ON, lastBackup: true };
    expect(await codeOf(w.set(asked))).toBe('LAST_BACKUP_NOT_POSSIBLE');
    w.facts.noLastBackup = null;
    await w.set(asked);
    w.facts.noLastBackup = '"db" has no storage.';
    expect((await w.set(ON)).notes.join()).toMatch(
      /waits for somebody\. "db" has no storage/,
    );
    expect(w.stack.previews.lastBackup).toBe(true);
  });
});

describe('a wait before what is closed is removed', () => {
  const ON = { create: true, remove: true, setUp: ['api'] };

  it('is saved, shown, and left out when it is none', async () => {
    const w = world();
    expect(await w.set({ ...ON, removeAfterHours: 24 })).toMatchObject({
      removeAfterHours: 24,
    });
    expect(w.stack.previews.removeAfterHours).toBe(24);
    expect(await w.plan({ ...ON, removeAfterHours: 24 })).toMatchObject({
      removeAfterHours: 24,
    });
    expect(await w.set({ ...ON, removeAfterHours: 0 })).toMatchObject({
      removeAfterHours: null,
    });
  });

  it('stays as it is when a request does not name it, until removing is turned off', async () => {
    const w = world();
    await w.set({ ...ON, removeAfterHours: 24 });
    expect(await w.plan(ON)).toMatchObject({ removeAfterHours: 24 });
    expect(await w.set({ ...ON, comment: true })).toMatchObject({
      removeAfterHours: 24,
    });
    await w.set({ ...ON, removeAfterHours: null });
    expect(w.stack.previews.removeAfterHours).toBeNull();
    await w.set({ ...ON, removeAfterHours: 24 });
    await w.set({ create: true });
    await w.set(ON);
    expect(w.stack.previews.removeAfterHours).toBeNull();
  });

  /** #1 and #2 closed five hours ago and #3 open, each with an instance. */
  async function three(settings: Partial<StackPreviewSettings>) {
    const w = world({ create: true, ...settings });
    for (const n of [1, 2, 3]) w.github.shop.open(n, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    const ago = new Date(Date.now() - 5 * 3_600_000).toISOString();
    w.github.shop.close(1, ago);
    w.github.shop.close(2, ago);
    expect(w.live()).toHaveLength(3);
    const notes = async (dto: object) => {
      const planned = (await w.plan(dto)).notes;
      const { notes: saved } = await w.set(dto);
      const about = (n: string) => /closed/.test(n);
      expect(saved.filter(about)).toEqual(planned.filter(about));
      return saved.filter(about);
    };
    const numberOf = (i: { origin: { pullRequest?: { number: number } } }) =>
      i.origin.pullRequest?.number ?? 0;
    const live = () => w.live().sort((a, b) => numberOf(a) - numberOf(b));
    return { ...w, live, notes };
  }
  const TWO =
    'Saving this removes 2 instances at once, with the data inside, because the pull request is closed already: #1 of acme/shop, #2 of acme/shop.';

  it('says which instances go at once when removing is turned on', async () => {
    const w = await three({});
    expect(await w.notes({ create: true, comment: true })).toEqual([]);
    expect(await w.notes(ON)).toEqual([TWO]);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
  });

  it('names them in the order of their pull requests, however they are stored', async () => {
    const w = await three({});
    w.github.shop.close(3, new Date(Date.now() - 5 * 3_600_000).toISOString());
    const numbers = async () =>
      (await w.plan(ON)).removesNow.map(({ number }) => number);
    const stored = w.instances.rows;
    stored.sort((a, b) => b.originKey.localeCompare(a.originKey));
    expect(await numbers()).toEqual([1, 2, 3]);
    stored.reverse();
    expect(await numbers()).toEqual([1, 2, 3]);
  });

  it('gives them by name to whoever may read them, before and after saving', async () => {
    const w = await three({});
    expect((await w.plan({ create: true })).removesNow).toEqual([]);
    const going = w.live().slice(0, 2);
    going.forEach((instance, i) => (instance.code = `code-${i}`));
    const { removesNow } = await w.plan(ON);
    expect(removesNow).toEqual(
      going.map(({ id, code }, i) => ({
        repository: 'acme/shop',
        number: i + 1,
        instanceId: id,
        name: `${w.stack.name} (${code})`,
        backedUp: false,
        notBackedUpBecause: null,
        stays: false,
      })),
    );
    going[0].clusterId = 'far';
    w.facts.unread = 'far';
    expect((await w.plan(ON)).removesNow).toEqual([
      {
        ...removesNow[0],
        instanceId: null,
        name: null,
        backedUp: null,
        stays: null,
      },
      removesNow[1],
    ]);
    w.facts.unread = '';
    expect((await w.set(ON)).removesNow).toEqual(removesNow);
    expect((await w.set({})).removesNow).toEqual([]);
  });

  it('removes no more than was agreed to when others are closed meanwhile', async () => {
    const w = await three({});
    const agreed = [{ repository: 'Acme/Shop', number: 1 }];
    const before = structuredClone(w.stack.previews);
    const more = /also remove the instance of #2 of acme\/shop, with the data/;
    await expect(w.set({ ...ON, removes: agreed })).rejects.toThrow(more);
    await expect(w.set({ ...ON, removes: [] })).rejects.toMatchObject({
      response: { code: 'STACK_PREVIEWS_REMOVE_MORE' },
    });
    w.github.shop.fails.set('pulls.get', 503);
    await expect(w.set({ ...ON, removes: agreed })).rejects.toMatchObject({
      response: { code: 'STACK_PREVIEWS_REMOVE_MORE' },
    });
    w.github.shop.fails.clear();
    expect(w.stack.previews).toEqual(before);
    await w.rounds.run();
    expect(w.live()).toHaveLength(3);
    const all = [...agreed, { repository: 'acme/shop', number: 2 }];
    const saved = await w.set({ ...ON, removes: all });
    expect(saved.removesNow).toHaveLength(2);
  });

  it('says of each whether it is backed up first, and why not only to whoever may read it', async () => {
    const w = await three({});
    const [one, two] = w.live();
    const because = 'It runs code of another repository.';
    w.facts.foreseen = { [two.id]: { backedUp: false, because, stays: false } };
    const dto = { ...ON, lastBackup: true };
    const plan = await w.plan(dto);
    expect(plan.removesNow).toMatchObject([
      { number: 1, backedUp: true, notBackedUpBecause: null },
      { number: 2, backedUp: false, notBackedUpBecause: because },
    ]);
    expect(w.foreseen[0]).toMatchObject({
      id: one.id,
      previews: { lastBackup: true, by: ANNA },
    });
    const note = plan.notes.find((n) => /Saving this/.test(n));
    expect(note).toMatch(/^Saving this removes 2 instances, because/);
    expect(note).toMatch(/Of 1, .* backed up first/);
    expect(note).toMatch(/1 goes without a backup \(#2 of acme\/shop\)/);
    expect(note).not.toContain(because);
    two.clusterId = 'far';
    w.facts.unread = 'far';
    expect((await w.plan(dto)).removesNow[1]).toEqual({
      repository: 'acme/shop',
      number: 2,
      instanceId: null,
      name: null,
      backedUp: null,
      notBackedUpBecause: null,
      stays: null,
    });
    w.facts.foreseen = {};
    w.facts.unread = '';
    expect((await w.plan(dto)).notes.join()).toMatch(
      /Their PostgreSQL and MariaDB databases are backed up first, and the rest goes/,
    );
    await expect(w.set({ ...dto, removes: [] })).rejects.toThrow(
      /because the pull request is closed.*backed up first, and the rest goes/,
    );
    w.github.shop.fails.set('pulls.get', 503);
    const [unknown] = (await w.plan(dto)).notes.filter((n) => /GitHub/.test(n));
    expect(unknown).toMatch(/backed up first where they can be/);
    expect(unknown).not.toContain('with the data inside');
  });

  it.each([
    [false, /1 goes without a backup \(#2 of acme\/shop\): .* lost at once\./],
    [true, /1 cannot be backed up, and stays until .* \(#2 of acme\/shop\)\./],
    [null, /1 may go without a backup \(#2 of acme\/shop\): Flui could not/],
  ])('says whether one without a backup stays (%s)', async (stays, words) => {
    const w = await three({});
    const [, two] = w.live();
    const because = 'So it is.';
    w.facts.foreseen = { [two.id]: { backedUp: false, because, stays } };
    const { removesNow, notes } = await w.plan({ ...ON, lastBackup: true });
    expect(removesNow).toMatchObject([
      { number: 1, stays: false },
      { number: 2, stays },
    ]);
    const said = notes.join();
    expect(said).toMatch(words);
    expect(said.match(/#2 of/g)).toHaveLength(2);
  });

  it.each([true, false])(
    'says nothing of the backup of one that whoever asks may not read, whatever it is (%s)',
    async (backedUp) => {
      const w = await three({});
      const [one, two] = w.live();
      const none = {
        backedUp: false,
        because: 'It never became ready.',
        stays: false,
      };
      w.facts.foreseen = {
        [two.id]: { backedUp, because: null, stays: false },
      };
      two.clusterId = 'far';
      w.facts.unread = 'far';
      const dto = { ...ON, lastBackup: true };
      const told = async () => {
        const [note] = (await w.plan(dto)).notes;
        const refused = await w.set({ ...dto, removes: [] }).then(
          () => 'done',
          (e: Error) => e.message,
        );
        return [note, refused];
      };
      for (const said of await told()) {
        expect(said).toContain('#1 of acme/shop, #2 of acme/shop');
        expect(said).toMatch(/Of 1, the PostgreSQL .* and the rest goes\./);
        expect(said).not.toMatch(/Their|without a backup/);
      }
      Object.assign(w.facts.foreseen, { [one.id]: none });
      for (const said of await told()) {
        expect(said).toMatch(/1 goes without a backup \(#1 of acme\/shop\)/);
      }
      one.clusterId = 'far';
      for (const said of await told()) {
        expect(said).toContain('#1 of acme/shop, #2 of acme/shop');
        expect(said).not.toMatch(/backup|backed up|data inside| {2}|undefined/);
      }
      // What they are is not said by what is, with last backups off either.
      w.facts.foreseen = {
        [two.id]: { backedUp, because: null, stays: false },
      };
      const off = (await w.plan(ON)).notes[0];
      expect(off).toMatch(/at once, with the data inside/);
      expect(off).not.toMatch(/backed up/);
    },
  );

  it('says what is lost when none of them can be backed up, and leaves out one that ends anyway', async () => {
    const w = await three({});
    const [one, two, open] = w.live();
    Object.assign(open, { expiresAt: new Date(Date.now() - 60_000) });
    const none = {
      backedUp: false,
      because: 'It never became ready.',
      stays: false,
    };
    w.facts.foreseen = { [one.id]: none, [two.id]: none };
    const dto = { ...ON, lastBackup: true };
    const lost = /2 go without a backup \(#1 of acme\/shop, #2 of acme\/shop\)/;
    const plan = await w.plan(dto);
    expect(plan.removesNow).toHaveLength(2);
    expect(plan.notes.join()).toMatch(lost);
    await expect(w.set({ ...dto, removes: [] })).rejects.toThrow(lost);
    // One a person was told goes with a backup, whatever the settings say.
    w.facts.foreseen = {
      [one.id]: { backedUp: true, because: null, stays: false },
    };
    await expect(w.set({ ...ON, removes: [] })).rejects.toThrow(
      /1 goes without a backup \(#2 of acme\/shop\)/,
    );
  });

  it('leaves out one that stays until somebody chooses, and still answers when it cannot tell', async () => {
    const w = await three({});
    const [one] = w.live();
    w.facts.foreseen = { [one.id]: null };
    const dto = { ...ON, lastBackup: true };
    expect((await w.plan(dto)).removesNow).toMatchObject([{ number: 2 }]);
    w.facts.foreseen = new Error('ECONNREFUSED 10.0.0.1');
    const { removesNow } = await w.plan(dto);
    expect(removesNow).toMatchObject([{ backedUp: false }, { number: 2 }]);
    expect(removesNow[0].notBackedUpBecause).toMatch(/could not tell/);
  });

  it.each([
    ['off, with the rest as it was', { create: true, remove: true }],
    ['off, with nothing removed any more', { create: true }],
    ['off with everything else', {}],
  ])(
    'says which only waited for a last backup when that is turned %s',
    async (_, dto) => {
      const set = { remove: true, lastBackup: true };
      const w = await three(set);
      const [one, , open] = w.live();
      const past = new Date(Date.now() - 60_000);
      Object.assign(one, { expiresAt: past });
      Object.assign(open, { expiresAt: past });
      const kept = await w.plan({ ...dto, remove: true, lastBackup: true });
      expect(kept.removesNow).toEqual([]);
      const off = { ...dto, lastBackup: false };
      const { removesNow, notes } = await w.plan(off);
      const numbers = 'remove' in dto ? [1, 2, 3] : [1, 3];
      expect(removesNow.map((r) => r.number)).toEqual(numbers);
      expect(notes.join()).toMatch(/with the data inside.*end has come/);
      expect(await codeOf(w.set({ ...off, removes: [] }))).toBe(
        'STACK_PREVIEWS_REMOVE_MORE',
      );
      w.facts.foreseen = Object.fromEntries(w.live().map((i) => [i.id, null]));
      expect((await w.plan(off)).removesNow).toEqual([]);
    },
  );

  it('gives none when GitHub does not say which', async () => {
    const w = await three({});
    w.github.shop.fails.set('pulls.get', 503);
    const plan = await w.plan(ON);
    expect(plan.removesNow).toBeNull();
    expect(plan.notes.join()).toContain('GitHub does not say now');
  });

  it('says so when the wait gets shorter, and not when it still has to pass', async () => {
    const ALONE = { create: true, remove: true };
    const w = await three({ remove: true, removeAfterHours: 24 });
    await w.rounds.run();
    expect(w.live()).toHaveLength(3);
    expect(await w.notes({ ...ALONE, removeAfterHours: 48 })).toEqual([]);
    expect(await w.notes({ ...ALONE, removeAfterHours: 6 })).toEqual([]);
    expect(await w.notes({ ...ALONE, removeAfterHours: 4 })).toEqual([TWO]);
  });

  it('has Flui try again what GitHub did not let it say of a closed one', async () => {
    const w = await three({ comment: true });
    w.github.shop.fails.set('issues.update', 403);
    await w.rounds.run();
    const one = () => w.github.shop.comments.find((c) => c.number === 1).body;
    expect(one()).toContain('preparing');
    w.github.shop.fails.clear();
    await w.rounds.run();
    expect(one()).toContain('preparing');
    await w.set({ create: true, comment: true });
    await w.rounds.run();
    expect(one()).toContain('the pull request is closed');
  });

  it('says so when a repository is set up again, by the state GitHub gives', async () => {
    const w = await three({ remove: true, removeAfterHours: 1 });
    await w.set({ ...ON, takeAway: ['api'] }).catch(() => undefined);
    w.workflows.rows.length = 0;
    const plan = await w.plan({ ...ON, setUp: ['api'] });
    expect(plan.notes).toContain(TWO);
  });

  it('says that it does not know when GitHub does not answer', async () => {
    const w = await three({});
    w.github.shop.down = true;
    const [note, ...others] = await w.notes(ON);
    expect(others).toEqual([]);
    expect(note).toMatch(/GitHub does not say.*#1.*#2.*#3/);
  });

  it('is refused without removing, rather than kept without a use', async () => {
    const w = world();
    const alone = { create: true, removeAfterHours: 24 };
    expect(await codeOf(w.plan(alone))).toBe(400);
    expect(await codeOf(w.set(alone))).toBe(400);
    expect(w.stack.previews).toBeNull();
    expect(w.done).toEqual([]);
  });

  it('gives each pull request the time its instance goes', async () => {
    const w = world({ create: true, remove: true, removeAfterHours: 24 });
    const now = async () =>
      (await w.service.get(as(ANNA), P, SHOP)).pullRequests[0];
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    expect((await now()).goesAwayAt).toBeNull();
    await w.builtNow();
    const { expiresAt } = w.live()[0];
    expect((await now()).goesAwayAt).toEqual(expiresAt);
    const closed = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    w.github.shop.close(1, closed.toISOString());
    await w.rounds.run();
    expect(await now()).toMatchObject({
      state: 'closed',
      instanceId: w.live()[0].id,
      goesAwayAt: new Date(closed.getTime() + 24 * 3_600_000),
    });
    w.workflows.rows.length = 0;
    expect((await now()).goesAwayAt).toEqual(expiresAt);
  });
});

describe('asking for one pull request', () => {
  /** Answered before what follows is done: that is waited for here. */
  const ask = async (
    w: ReturnType<typeof world>,
    dto: object,
    user = BRUNO,
  ) => {
    const followed = jest.spyOn(w.previews, 'follow');
    const answer = await w.service.ask(as(user), P, SHOP, dto as never);
    await followed.mock.results[0].value;
    followed.mockRestore();
    return answer;
  };

  it('leaves one that anybody could open to a person', async () => {
    const w = world();
    w.github.shop.open(1, ['api/main.ts']);
    w.github.shop.open(2, ['api/main.ts'], { fork: true });
    const ask = (number: number, agent: boolean, user: object = {}) =>
      codeOf(
        w.service.ask(
          { userId: ANNA, ...user } as never,
          P,
          SHOP,
          { number, repository: 'acme/shop' } as never,
          { agent },
        ),
      );
    const limited = { temporaryInstancesOnly: true };
    w.stack.instanceDefaults = { signIn: false };
    expect(await ask(1, true)).toBe('STACK_INSTANCE_OPEN');
    expect(await ask(1, false, limited)).toBe(403);
    expect(w.rows.rows).toEqual([]);
    expect(await ask(2, true)).not.toBe('STACK_INSTANCE_OPEN');
    expect(await ask(1, false)).toBe('done');
    w.stack.instanceDefaults = { signIn: true };
    expect(await ask(1, true, limited)).toBe('done');
    // It is made with a sign-in, whatever its stack says of the others.
    w.stack.instanceDefaults = { signIn: false };
    w.rehearsal.shared = [{ name: 'mail' }];
    expect(await ask(1, true, limited)).toBe('done');
  });

  it('makes it with everything off, in the name of who asks', async () => {
    const w = world();
    w.github.shop.open(1, ['api/main.ts']);
    expect(await ask(w, { number: 1 })).toMatchObject({
      repository: 'acme/shop',
      number: 1,
      instanceId: null,
    });
    await w.rounds.run();
    await w.builtNow();
    expect(
      w.live().map((i) => [i.originKey, i.requestedBy, i.clusterId]),
    ).toEqual([[previewKey('42', 1), BRUNO, CLUSTER]]);
    expect((await ask(w, { number: 1 })).instanceId).toBe(w.live()[0].id);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
  });

  it.each([
    ['there is not', { number: 9 }, 'PREVIEW_VERSION_UNKNOWN'],
    ['is closed', { number: 2 }, 'PREVIEW_PULL_REQUEST_CLOSED'],
    ['is of a fork', { number: 3 }, 'PREVIEW_FORK_REFUSED'],
    ['is in a repository of nobody', { number: 1, repository: 'x/y' }, 400],
  ])('is refused for one that %s', async (_, dto, code) => {
    const w = world();
    w.github.shop.open(1, ['api/a']).open(2, ['api/a']);
    w.github.shop.open(3, ['api/a'], { fork: true });
    w.github.shop.close(2);
    expect([await codeOf(ask(w, dto)), w.rows.rows]).toEqual([code, []]);
  });

  it('keeps that the data is good for the state it was seen in, and only when it was in doubt', async () => {
    const w = world();
    w.github.shop.open(1, ['api/main.ts']);
    await ask(w, { number: 1, dataChecked: true });
    expect(w.rows.rows[0].vouchedGeneration).toBeNull();
    await w.rounds.run();
    await w.builtNow();
    const [live] = w.live();
    Object.assign(live, { state: 'needs_check', generation: 4 });
    const fixed = w.github.shop.push(1, 'fixed');
    await ask(w, { number: 1 });
    expect(w.rows.rows[0]).toMatchObject({
      vouchedGeneration: null,
      publicNote: DATA_IN_DOUBT,
    });
    await ask(w, { number: 1, dataChecked: true });
    expect(w.rows.rows[0].vouchedGeneration).toBe(4);
    await w.builtNow();
    expect(w.running()).toEqual({ api: fixed });
  });

  it('is refused before anything is built where servers are not kept apart', async () => {
    const w = world();
    w.github.shop.open(1, ['api/main.ts']);
    w.facts.isolated = false;
    expect(await codeOf(ask(w, { number: 1 }))).toBe(
      'STACK_INSTANCE_NOT_ISOLATED',
    );
    expect(w.rows.rows).toEqual([]);
    w.facts.isolated = true;
    expect(await codeOf(ask(w, { number: 1 }))).toBe('done');
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
    // One there is already is asked again: it waits by itself.
    w.facts.isolated = false;
    expect(await codeOf(ask(w, { number: 1 }))).toBe('done');
  });
});
