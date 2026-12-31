jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ClusterType } from '../../infrastructure/clusters/entities/cluster.entity';
import { FakeGithub } from '../../preview-builds/testing/fake-github';
import {
  ANNA,
  BRUNO,
  CLUSTER,
  SHOP,
  previewsWorld,
} from '../testing/previews-world';
import { STACK_INSTANCE_CLUSTER_CODE, stackConflict } from '../stack-errors';
import { ForkPreviewsService } from './fork-previews.service';
import { PreviewPlaceService } from './preview-place.service';
import { PreviewVersionsService } from './preview-versions.service';
import { StackPreviewSettings, previewKey } from './stack-previews.core';

const APART = '99999999-9999-4999-8999-999999999999';
const HOUR = 3_600_000;
const ALL = { create: true, update: true, remove: true, recreate: true };

function world(settings: Partial<StackPreviewSettings> | null = ALL) {
  const w = previewsWorld(settings);
  w.stack.forkPreviews = {
    clusterId: APART,
    by: BRUNO,
    at: '2026-01-01T00:00:00.000Z',
  };
  w.workflows.rows.forEach((r) => (r.forks = true));
  const shop = w.github.shop as FakeGithub;
  const opened = () => shop.open(1, ['api/main.ts'], { fork: true });
  const left = () => ['api', 'web'].forEach((s) => shop.builtByFork(1, s));
  /** Its runs end, Flui publishes what they left, and the instance is asked for. */
  const made = async () => {
    opened();
    left();
    await w.rounds.run();
    await w.builtNow();
    w.settled();
  };
  return { ...w, shop, opened, left, made };
}

describe('pull requests of other repositories', () => {
  it('run nowhere until an administrator allows them', async () => {
    const w = world();
    w.stack.forkPreviews = null;
    w.opened();
    w.left();
    await w.rounds.run();
    await w.rounds.run();
    expect(w.shop.started).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(w.row().note).toMatch(/another repository/);

    // Allowed since: this commit was answered already, and the next one is built.
    w.stack.forkPreviews = { clusterId: APART, by: BRUNO, at: '' };
    await w.rounds.run();
    expect(w.shop.started).toEqual([]);
    w.shop.push(1, 'next');
    w.left();
    await w.rounds.run();
    expect(w.shop.started).toHaveLength(2);
  });

  it('get an instance on the cluster chosen, all of it built from them, in the name of who allowed it', async () => {
    const w = world();
    await w.made();
    expect(w.shop.started.map((s) => s.file)).toEqual([
      'preview-flui-api.forks.yml',
      'preview-flui-web.forks.yml',
    ]);
    const [instance] = w.live() as any[];
    expect(instance).toMatchObject({
      clusterId: APART,
      requestedBy: BRUNO,
      originKey: previewKey('42', 1),
      origin: {
        via: 'pull_request',
        pullRequest: { repository: 'acme/shop', number: 1, fork: true },
      },
    });
    const { sha } = w.shop.pulls.get(1);
    expect(
      instance.versions.map((v: any) => v.image.ref.split('@')[0]),
    ).toEqual(
      ['api', 'web'].map(
        (id) => `registry.example.test/apps/${id}-forks:fork-1-${sha}`,
      ),
    );
    expect(instance.fork).toEqual({
      declared: { api: expect.any(Object), web: expect.any(Object) },
      runs: { api: expect.any(Object), web: expect.any(Object) },
    });
    // Nobody is told anything on GitHub.
    expect(w.shop.comments).toEqual([]);
    expect(w.shop.statuses).toEqual([]);
  });

  it('are never taken for a version of an ordinary instance, even once built', async () => {
    const w = world();
    await w.made();
    const versions = new PreviewVersionsService(
      w.apps as never,
      w.builds,
      w.pullRequests,
      w.copies,
    );
    await expect(
      versions.ofNew(SHOP, [
        { component: 'api', from: 'pull_request', ref: '1' },
      ]),
    ).rejects.toMatchObject({ response: { code: 'PREVIEW_FORK_REFUSED' } });
  });

  it('say what the instance goes without', async () => {
    const w = world();
    w.rehearsal.needed = [
      { component: 'api', variable: 'API_KEY', why: 'fork' },
    ];
    await w.made();
    expect(w.row().note).toContain('It goes without API_KEY of "api".');
    expect(w.row().note).toContain('scheduled job nightly of "api"');
  });

  it('wait for GitHub without an attempt lost, and stop at a build that failed', async () => {
    const w = world();
    w.opened();
    await w.rounds.run();
    expect(w.row()).toMatchObject({ settledSha: null });
    expect(w.row().note).toContain('has not built');
    w.shop.builtByFork(1, 'api', 'failure');
    w.row().retryAt = null;
    await w.rounds.run();
    expect(w.row().settledSha).toBe(w.shop.pulls.get(1).sha);
    expect(w.row().note).toContain('could not be built');
    expect([w.shop.started, w.calls]).toEqual([[], []]);
  });

  it('are looked at less and less while they wait for GitHub, and no more after a day', async () => {
    const w = world();
    w.opened();
    w.workflows.rows.forEach((r) => (r.forks = false));
    const waited = async (hours: number) => {
      const row = w.row();
      if (row) {
        row.retryAt = null;
        row.work.waitsSince = new Date(Date.now() - hours * HOUR).toISOString();
      }
      await w.rounds.run();
      return Math.round((+w.row().retryAt - Date.now()) / 60_000);
    };
    expect(await waited(0)).toBe(5);
    // Somebody here has to merge the workflow, so that is looked for as long as it takes.
    expect(await waited(30)).toBe(60);
    expect(w.row().note).toContain('has no workflow');
    w.workflows.rows.forEach((r) => (r.forks = true));
    expect(await waited(0.2)).toBe(5);
    expect(await waited(1)).toBe(60);
    expect(await waited(7)).toBe(360);
    expect(w.row().settledSha).toBeNull();
    await waited(24);
    expect(w.row()).toMatchObject({
      settledSha: w.shop.pulls.get(1).sha,
      retryAt: null,
      note: expect.stringContaining('looked for a day and stopped'),
    });
    const { length } = w.shop.asked;
    await w.rounds.run();
    expect(w.shop.asked.slice(length)).not.toContain('actions.runs');

    w.shop.push(1, 'next');
    await w.rounds.run();
    expect(w.row().settledSha).not.toBe(w.row().headSha);
    expect(+w.row().retryAt - Date.now()).toBeLessThan(6 * 60_000);
  });

  it('stay without new commits on a cluster they may no longer run on', async () => {
    const w = world();
    await w.made();
    const [{ versions }] = w.live() as any[];
    w.stack.forkPreviews = {
      ...w.stack.forkPreviews,
      clusterId: '88888888-8888-4888-8888-888888888888',
    };
    w.shop.push(1, 'next');
    w.left();
    const { length } = w.shop.started;
    await w.rounds.run();
    await w.rounds.run();
    expect(w.shop.started).toHaveLength(length);
    expect((w.live() as any[])[0].versions).toEqual(versions);
    expect(w.row().note).toContain('on another cluster');
  });

  it('get nothing once whoever allowed them is no longer an administrator', async () => {
    const w = world();
    w.users.rows.find((u) => u.id === BRUNO).isAdmin = false;
    await w.made();
    expect([w.shop.started, w.calls]).toEqual([[], []]);
    expect(w.row().note).toContain('no longer an administrator');
    expect(w.row().settledSha).toBeNull();
  });

  it('are not made while something is wrong with the cluster', async () => {
    const w = world();
    w.places.refuses = stackConflict(STACK_INSTANCE_CLUSTER_CODE, 'Not there.');
    await w.made();
    expect([w.shop.started, w.calls]).toEqual([[], []]);
    expect(w.row()).toMatchObject({ note: 'Not there.', settledSha: null });
  });

  it('are followed, and removed when they close', async () => {
    const w = world();
    await w.made();
    const sha = w.shop.push(1, 'next');
    w.left();
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: sha, web: sha });
    w.settled();
    w.shop.close(1);
    await w.rounds.run();
    expect(w.removed).toHaveLength(1);
  });

  it('get nothing new once it is no longer allowed, and their instances go as any other', async () => {
    const w = world();
    await w.made();
    const { length } = w.shop.started;
    w.stack.forkPreviews = null;
    const before = w.running();
    w.shop.push(1, 'next');
    w.left();
    await w.rounds.run();
    await w.rounds.run();
    expect(w.shop.started).toHaveLength(length);
    expect(w.running()).toEqual(before);
    w.shop.open(2, ['api/a'], { fork: true });
    w.shop.builtByFork(2, 'api');
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    w.shop.close(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
  });

  it('are not made when it stops being allowed at the last moment', async () => {
    const w = world();
    w.opened();
    w.left();
    await w.rounds.run();
    w.shop.finish();
    const { stands } = w.builds;
    w.builds.stands = async (...args) => {
      const answer = await stands.apply(w.builds, args);
      w.stacks.rows[0] = { ...w.stack, forkPreviews: null } as never;
      return answer;
    };
    await w.rounds.run();
    await w.rounds.run();
    expect(w.calls).toEqual([]);
  });
});

describe('the cluster they run on', () => {
  const places = (
    cluster: object | null,
    isolated = true,
    secret = 'key-hetzner',
  ) =>
    new PreviewPlaceService(
      { findOne: async () => cluster } as never,
      { isIsolated: async () => isolated } as never,
      { decrypt: () => 'k' } as never,
      {
        secretExists: async (_: string, name: string) => name === secret,
      } as never,
      {
        dns01WebhookConfigs: (p: string) =>
          p === 'none'
            ? []
            : [{ secretName: `key-${p}` }, { secretName: `flui-${p}` }],
      } as never,
    );
  const good = {
    id: APART,
    name: 'Apart',
    status: 'ready',
    clusterType: 'workload',
  };

  it.each([
    ['the one of the stack', CLUSTER, good, true],
    [
      'the one of Flui',
      APART,
      { ...good, clusterType: ClusterType.CONTROL },
      true,
    ],
    [
      'the one of Flui, as it was called',
      APART,
      { ...good, clusterType: ClusterType.OBSERVABILITY },
      true,
    ],
    ['one that is not ready', APART, { ...good, status: 'creating' }, true],
    ['one that is gone', APART, null, true],
  ])('is never %s', async (_, id, cluster, isolated) => {
    await expect(
      places(cluster, isolated).assertApart({ clusterId: CLUSTER }, id),
    ).rejects.toMatchObject({
      response: { code: STACK_INSTANCE_CLUSTER_CODE },
    });
  });

  it('has to keep applications apart, and says which keys it holds', async () => {
    await expect(
      places(good, false).assertApart({ clusterId: CLUSTER }, APART),
    ).rejects.toMatchObject({ status: 409 });
    const cluster = await places(good).assertApart(
      { clusterId: CLUSTER },
      APART,
    );
    expect(await places(good).keysOn(cluster)).toEqual(['hetzner']);
    expect(await places(good, true, 'flui-hetzner').keysOn(cluster)).toEqual([
      'hetzner',
    ]);
  });
});

describe('allowing them', () => {
  function allowing() {
    const w = previewsWorld(null);
    const done: string[] = [];
    const facts = {
      mayChange: true,
      github: true,
      components: ['api', 'web'],
      signIn: true,
    };
    const view = { id: 'shop' };
    const settings = {
      open: async () => ({ view, stack: w.stack }),
      person: async () => ANNA,
      componentsOf: async () =>
        w.apps.rows
          .filter((app) => facts.components.includes(app.id))
          .map((app) => ({ app, name: app.id })),
      get: async () => ({ forks: w.stack.forkPreviews }),
    };
    const file = (id: string) =>
      `.github/workflows/preview-flui-${id}.forks.yml`;
    const has = new Set<string>();
    const workflows = {
      planForks: async (id: string) => ({ path: file(id), workflowYaml: id }),
      installForks: async (id: string) => {
        done.push(`install ${id}`);
        has.add(id);
        return { workflowUrl: '' };
      },
      leftovers: async (id: string) => ({
        repository: 'acme/shop',
        forksPath: has.has(id) ? file(id) : null,
      }),
      removeForks: async (id: string) => {
        done.push(`remove ${id}, allowed: ${!!w.stack.forkPreviews}`);
        if (!facts.github) throw new Error('GitHub is away');
        return { removed: true, left: null as null };
      },
    };
    const others = [{ id: 'b', name: 'billing' }];
    const service = new ForkPreviewsService(
      w.stacks as never,
      w.rows as never,
      { find: async () => others } as never,
      { changeable: async () => facts.mayChange } as never,
      settings as never,
      w.places as never,
      workflows as never,
      w.pullRequests,
      { forkQuotaBytes: 5 * 1024 ** 3 } as never,
      { hasSignIn: async () => facts.signIn } as never,
    );
    w.places.keysOn = async () => ['hetzner'];
    return { ...w, service, done, facts, others };
  }
  const user = { userId: ANNA } as never;

  it('shows first what it does not keep safe, and what is on that cluster', async () => {
    const w = allowing();
    const plan = await w.service.plan(user, 'p1', 'shop', { clusterId: APART });
    expect(plan.adds.map((a) => a.component)).toEqual(['api', 'web']);
    expect(plan.blocked).toEqual([]);
    expect(plan.doesNotProtect[0]).toMatch(
      /gets to the servers of Apart.*passwords and keys kept there/,
    );
    expect(plan.found).toEqual([
      'Another application runs on Apart: billing.',
      expect.stringContaining('keeps the key Flui uses for domains at hetzner'),
    ]);
    expect(plan.needs).toEqual([
      expect.stringContaining('"Run workflows from fork pull requests"'),
    ]);
    expect(JSON.stringify(plan)).not.toMatch(/namespace|kubernetes|pod\b/i);
    expect([w.done, w.stack.forkPreviews ?? null]).toEqual([[], null]);
  });

  it('says how much of the registry they may take, what GitHub may give them, and what moving them leaves behind', async () => {
    const w = allowing();
    const plan = async (clusterId: string) =>
      w.service.plan(user, 'p1', 'shop', { clusterId });
    const first = await plan(APART);
    expect(first.doesNotProtect.join(' ')).toMatch(/5 GB.*a token that writes/);
    expect(first.found.join(' ')).not.toContain('another cluster now');
    w.stack.forkPreviews = { clusterId: APART, by: BRUNO, at: '' };
    expect((await plan(APART)).found.join(' ')).not.toContain(
      'another cluster',
    );
    expect((await plan(CLUSTER)).found.join(' ')).toContain(
      'another cluster now',
    );
  });

  it('says when nothing on that cluster can ask people to sign in', async () => {
    const w = allowing();
    const needs = async () =>
      (
        await w.service.plan(user, 'p1', 'shop', { clusterId: APART })
      ).needs.join(' ');
    expect(await needs()).not.toContain('Auth Proxy');
    w.facts.signIn = false;
    expect(await needs()).toContain('Install the Flui Auth Proxy on Apart');
  });

  it('says why it cannot be, and then changes nothing', async () => {
    const w = allowing();
    w.places.refuses = stackConflict(STACK_INSTANCE_CLUSTER_CODE, 'No.');
    const plan = await w.service.plan(user, 'p1', 'shop', { clusterId: APART });
    expect(plan.blocked).toEqual([
      { code: STACK_INSTANCE_CLUSTER_CODE, message: 'No.' },
    ]);
    await expect(
      w.service.set(user, 'p1', 'shop', { clusterId: APART }),
    ).rejects.toMatchObject({ status: 409 });
    expect([w.done, w.stack.forkPreviews ?? null]).toEqual([[], null]);
  });

  it.each([
    [
      'come from several repositories',
      ['api', 'web', 'site'],
      /These come from 2: acme\/shop, acme\/site/,
    ],
    [
      'are not all set up',
      ['api', 'web', 'worker'],
      /That is acme\/shop here\. Set up previews for worker too/,
    ],
  ])(
    'is refused before anything is written while its components %s',
    async (_how, components, why) => {
      const w = allowing();
      w.apps.rows.push({
        ...w.apps.rows[0],
        id: 'worker',
        sourceType: ApplicationSourceType.GIT_BUILD,
      } as never);
      w.facts.components = components;
      const { blocked, adds } = await w.service.plan(user, 'p1', 'shop', {
        clusterId: APART,
      });
      expect([blocked.map((b) => b.code), adds]).toEqual([
        ['PREVIEW_FORKS_ONE_REPOSITORY'],
        [],
      ]);
      expect(blocked[0].message).toMatch(why);
      await expect(
        w.service.set(user, 'p1', 'shop', { clusterId: APART }),
      ).rejects.toMatchObject({ status: 409 });
      expect([w.done, w.stack.forkPreviews ?? null]).toEqual([[], null]);
    },
  );

  it('puts the file in the repositories, then records who and where', async () => {
    const w = allowing();
    const { forks } = await w.service.set(user, 'p1', 'shop', {
      clusterId: APART,
    });
    expect(w.done).toEqual(['install api', 'install web']);
    expect(forks).toMatchObject({ clusterId: APART, by: ANNA });
  });

  it('is taken back at once, whatever GitHub answers', async () => {
    const w = allowing();
    await w.service.set(user, 'p1', 'shop', { clusterId: APART });
    w.done.length = 0;
    w.facts.github = false;
    const { forks, changed } = await w.service.unset(user, 'p1', 'shop', {});
    expect(forks).toBeNull();
    expect(w.done[0]).toBe('remove api, allowed: false');
    expect(changed[0].left[0]).toContain('preview-flui-api.forks.yml');
    w.facts.mayChange = false;
    await expect(w.service.unset(user, 'p1', 'shop', {})).rejects.toMatchObject(
      { status: 403 },
    );
  });
});
