jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { webhookTokenFor } from '../../repositories/services/webhook-secret';
import { BuildReportingService } from './build-reporting.service';

const SHARED = 'env:\n  T: ${{ secrets.FLUI_WEBHOOK_TOKEN }}\n';
const OWN = 'env:\n  T: ${{ secrets.FLUI_WEBHOOK_TOKEN_SHOP_API }}\n';
const INLINE = 'X-Flui-Token: written-in-the-file\n';

interface App {
  id: string;
  webhookToken: string;
  deletedAt?: Date;
  workflow?: string | null;
  mine?: boolean;
}

function setup(
  apps: App[],
  github: {
    save?: Error;
    saveNamed?: string;
    read?: Error;
    hidden?: Error;
    disconnected?: boolean;
  } = {},
) {
  const rows = apps.map((app) => ({
    name: app.id,
    slug: `shop-${app.id}`,
    userId: 'u1',
    sourceConfig: { type: 'git_build', repositoryId: 'r1', branch: 'main' },
    ...app,
  }));
  const steps: string[] = [];
  const mine = (row: { mine?: boolean }) => row.mine !== false;
  const saved: string[] = [];
  /** What GitHub holds now, by secret name. */
  const secrets: Record<string, string> = {};
  let slowUpdates = 1;
  let queue: Promise<unknown> = Promise.resolve();
  const service = new BuildReportingService(
    {
      findByIdLite: async (id: string) => rows.find((r) => r.id === id) ?? null,
      findSharingWebhookSecret: async () =>
        rows.filter((r) => !r.webhookToken.startsWith('flui_wh_')),
      withRepositorySecrets: (_repo: string, work: () => Promise<unknown>) => {
        const turn = queue.then(work);
        queue = turn.catch(() => undefined);
        return turn;
      },
      replaceSharedWebhookToken: async (ids: string[], token: string) => {
        // The first writer is held up, so that a second one can overtake it.
        for (let i = slowUpdates-- > 0 ? 50 : 0; i > 0; i--)
          await Promise.resolve();
        steps.push('applications');
        for (const row of rows)
          if (ids.includes(row.id)) row.webhookToken = token;
      },
    } as never,
    {
      findOwnedById: async () =>
        github.disconnected
          ? null
          : {
              owner: 'acme',
              repositoryName: 'shop',
              repositoryFullName: 'acme/shop',
              defaultBranch: 'main',
            },
    } as never,
    {
      assertRepositoryVisible: async () => {
        if (github.hidden) throw github.hidden;
      },
      readWorkflow: async (
        _u: string,
        _o: string,
        _r: string,
        _b: string,
        { appId }: { appId: string },
      ) => {
        if (github.read) throw github.read;
        const row = rows.find((r) => r.id === appId)!;
        return row.workflow === undefined ? SHARED : row.workflow;
      },
      saveRepoSecret: async (
        _u: string,
        _o: string,
        _r: string,
        name: string,
        value: string,
      ) => {
        if (github.save && (!github.saveNamed || github.saveNamed === name))
          throw github.save;
        secrets[name] = value;
        steps.push(name);
        saved.push(value);
      },
    } as never,
    {
      filterReadable: async (_u: unknown, list: { mine?: boolean }[]) =>
        list.filter(mine),
      can: async (_u: unknown, _a: string, row: { mine?: boolean }) =>
        mine(row),
    } as never,
  );
  let user = { userId: 'u1' } as never;
  return {
    rows,
    steps,
    saved,
    secrets,
    as: (caller: object) => {
      user = { userId: 'u1', ...caller } as never;
    },
    force: () => service.repair(user, 'api', { force: true }),
    view: () => service.view(user, 'api'),
    repair: () => service.repair(user, 'api'),
  };
}

const TWO: App[] = [
  { id: 'api', webhookToken: 'first' },
  { id: 'web', webhookToken: 'second' },
];

describe('whether the builds of a repository can report back', () => {
  it('is in doubt when its applications expect different values', async () => {
    const t = setup(TWO);
    await expect(t.view()).resolves.toEqual({
      repository: 'acme/shop',
      connectionProblem: null,
      needsRepair: true,
      applications: [
        { id: 'api', name: 'api' },
        { id: 'web', name: 'web' },
      ],
      hiddenApplications: 0,
    });
    expect(t.steps).toEqual([]);
  });

  it('is in doubt when the one that replaced the secret has been deleted', async () => {
    const t = setup([TWO[0], { ...TWO[1], deletedAt: new Date() }]);
    await expect(t.view()).resolves.toMatchObject({
      needsRepair: true,
      applications: [{ id: 'api' }],
    });
  });

  it.each([
    ['there is only one', [TWO[0]]],
    [
      'the other one carries its token as text',
      [TWO[0], { ...TWO[1], workflow: INLINE }],
    ],
    [
      'the other one has a secret of its own',
      [TWO[0], { id: 'web', webhookToken: webhookTokenFor(null) }],
    ],
  ])('is not in doubt when %s', async (_when, apps) => {
    await expect(setup(apps).view()).resolves.toMatchObject({
      needsRepair: false,
      applications: [{ id: 'api' }],
    });
  });

  it('is in doubt when the other one moved to a secret of its own after replacing the shared one', async () => {
    const t = setup([
      TWO[0],
      { ...TWO[1], workflow: OWN.replace('API', 'WEB') },
    ]);
    await expect(t.view()).resolves.toMatchObject({
      needsRepair: true,
      applications: [{ id: 'api' }],
    });
  });

  it('does not pass for in order when Flui can no longer see the repository', async () => {
    const hidden = Object.assign(new Error('Not Found'), { status: 404 });
    const t = setup([TWO[0]], { hidden, read: hidden });
    await expect(t.view()).resolves.toMatchObject({
      connectionProblem: expect.stringContaining('can no longer see acme/shop'),
    });
  });

  it('does not pass for in order when the repository is no longer connected', async () => {
    const t = setup([TWO[0]], { disconnected: true });
    await expect(t.view()).resolves.toMatchObject({
      repository: null,
      connectionProblem: expect.stringContaining('no longer connected'),
    });
  });

  it('still answers when the workflows cannot be read, from what is stored', async () => {
    const t = setup(TWO, { read: new Error('503') });
    await expect(t.view()).resolves.toMatchObject({ needsRepair: true });
  });

  it('counts the applications the caller cannot see without naming them', async () => {
    const t = setup([TWO[0], { ...TWO[1], mine: false }]);
    await expect(t.view()).resolves.toMatchObject({
      applications: [{ id: 'api' }],
      hiddenApplications: 1,
    });
  });
});

describe('repairing it', () => {
  it('writes GitHub first and leaves every application with that value', async () => {
    const t = setup(TWO);
    await expect(t.repair()).resolves.toMatchObject({
      repaired: [{ id: 'api' }, { id: 'web' }],
      skipped: [],
    });
    expect(t.steps.slice(-2)).toEqual(['FLUI_WEBHOOK_TOKEN', 'applications']);
    expect(t.rows.map((r) => r.webhookToken)).toEqual([t.saved[0], t.saved[0]]);
    await expect(t.view()).resolves.toMatchObject({ needsRepair: false });
  });

  it('settles it for good though a deleted application still holds an old value', async () => {
    const t = setup([TWO[0], { ...TWO[1], deletedAt: new Date() }]);
    await t.repair();
    expect(t.rows[1].webhookToken).toBe('second');
    await expect(t.view()).resolves.toMatchObject({ needsRepair: false });
  });

  it('changes nothing when GitHub refuses', async () => {
    const t = setup(TWO, { save: new Error('403') });
    await expect(t.repair()).rejects.toThrow(
      /GitHub did not accept the new secret on acme\/shop \(403\)/,
    );
    expect(t.rows.map((r) => r.webhookToken)).toEqual(['first', 'second']);
  });

  it('changes nothing when GitHub does not show the workflows', async () => {
    const t = setup(TWO, { read: new Error('503') });
    await expect(t.repair()).rejects.toThrow('Nothing was changed');
    expect(t.steps).toEqual([]);
  });

  it.each([
    ['carries its token as text', INLINE],
    ['reads a secret of its own', OWN],
  ])(
    'leaves alone an application whose workflow %s',
    async (_how, workflow) => {
      const t = setup([
        { ...TWO[0], workflow },
        TWO[1],
        { id: 'job', webhookToken: 'third' },
      ]);
      await expect(t.repair()).resolves.toMatchObject({
        repaired: [{ id: 'web' }, { id: 'job' }],
        skipped: [{ id: 'api' }],
      });
      expect(t.rows[0].webhookToken).toBe('first');
    },
  );

  it.each([INLINE, OWN])(
    'does not replace the secret again for an application it leaves alone',
    async (workflow) => {
      const t = setup([
        { ...TWO[0], workflow },
        TWO[1],
        { id: 'job', webhookToken: 'third' },
      ]);
      await t.repair();
      const written = t.saved.length;
      await expect(t.view()).resolves.toMatchObject({ needsRepair: false });
      await t.repair();
      expect(t.saved).toHaveLength(written);
    },
  );

  it('leaves GitHub and the applications with one value when two people start it together', async () => {
    const t = setup(TWO);
    await Promise.all([t.force(), t.force()]);
    expect(t.rows.map((r) => r.webhookToken)).toEqual([
      t.secrets.FLUI_WEBHOOK_TOKEN,
      t.secrets.FLUI_WEBHOOK_TOKEN,
    ]);
  });

  it('can be started again when everything seems in order', async () => {
    const t = setup(TWO);
    await t.repair();
    const first = t.secrets.FLUI_WEBHOOK_TOKEN;
    await expect(t.repair()).resolves.toEqual({ repaired: [], skipped: [] });
    await expect(t.force()).resolves.toMatchObject({
      repaired: [{ id: 'api' }, { id: 'web' }],
    });
    expect(t.secrets.FLUI_WEBHOOK_TOKEN).not.toBe(first);
    expect(t.rows[0].webhookToken).toBe(t.secrets.FLUI_WEBHOOK_TOKEN);
  });

  it('answers for a workflow still waiting in a pull request, which reads its own secret', async () => {
    const t = setup(TWO);
    await t.repair();
    expect(t.secrets.FLUI_WEBHOOK_TOKEN_SHOP_API).toBe(t.rows[0].webhookToken);
    expect(t.secrets.FLUI_WEBHOOK_TOKEN_SHOP_WEB).toBe(t.rows[1].webhookToken);
  });

  it('includes an application whose first workflow is not merged yet', async () => {
    const t = setup([{ ...TWO[0], workflow: null }, TWO[1]]);
    await expect(t.repair()).resolves.toMatchObject({
      repaired: [{ id: 'api' }, { id: 'web' }],
    });
  });

  it('leaves the shared secret alone when one of the others is refused', async () => {
    const t = setup(TWO, {
      save: new Error('403'),
      saveNamed: 'FLUI_WEBHOOK_TOKEN_SHOP_WEB',
    });
    await expect(t.repair()).rejects.toThrow('403');
    expect(t.secrets.FLUI_WEBHOOK_TOKEN).toBeUndefined();
    expect(t.rows.map((r) => r.webhookToken)).toEqual(['first', 'second']);
  });

  it('refuses a key limited to some of the applications it would change', async () => {
    const t = setup(TWO);
    t.as({ applicationIds: ['api'] });
    await expect(t.repair()).rejects.toThrow('may not deploy all of them');
    expect(t.steps).toEqual([]);
  });

  it('refuses when it would change an application the caller may not deploy', async () => {
    const t = setup([TWO[0], { ...TWO[1], mine: false }]);
    await expect(t.repair()).rejects.toThrow('may not deploy all of them');
    expect(t.steps).toEqual([]);
  });
});
