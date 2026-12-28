jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { LeftoversService } from './leftovers.service';

const longAgo = new Date(Date.now() - 24 * 3600_000);
const justNow = new Date(Date.now() - 60_000);
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

const [LIVE, DELETED, UNKNOWN, LEAVING, JUST_DELETED] = [1, 2, 3, 4, 5].map(id);

const app = (appId: string, over: object = {}) => ({
  id: appId,
  name: `app-${appId.slice(-1)}`,
  status: 'running',
  deletedAt: null,
  k8sNamespace: 'p-web',
  ...over,
});

const object = (
  name: string,
  namespace: string,
  owner?: string,
  at = longAgo,
) => ({
  metadata: {
    name,
    namespace,
    labels: owner ? { 'flui-app-id': owner } : {},
    creationTimestamp: at.toISOString(),
  },
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
const space = (
  name: string,
  labels: Record<string, string> = {},
  since = longAgo,
) => ({
  metadata: { name, labels, creationTimestamp: since.toISOString() },
});

function build(opts: {
  objects?: Record<string, any[]>;
  spaces?: any[];
  apps?: any[];
  installs?: any[];
  services?: any[];
  answers?: boolean;
  users?: string[];
  unsure?: string[];
  operations?: any[];
  cluster?: object;
}) {
  const kubernetes = {
    listResourcesOrThrow: jest.fn(
      async (
        _kc: string,
        kind: string,
        selector: string,
        namespace?: string,
      ) => {
        if (opts.answers === false) throw new Error('timeout');
        if (kind === 'Namespace') {
          return (
            opts.spaces ?? [space('p-web', { 'flui.cloud/project': 'pr' })]
          );
        }
        return (opts.objects?.[kind] ?? []).filter((o) =>
          namespace
            ? o.metadata.namespace === namespace
            : o.metadata.labels[selector] !== undefined,
        );
      },
    ),
  };
  const service = new LeftoversService(
    {
      find: async () => [
        {
          id: 'c1',
          name: 'web',
          status: 'ready',
          kubeconfigEncrypted: 'kc',
          ...opts.cluster,
        },
      ],
    } as never,
    { find: async () => opts.apps ?? [] } as never,
    { find: async () => [{ id: 'pr' }] } as never,
    { find: async () => opts.installs ?? [] } as never,
    { find: async () => opts.services ?? [] } as never,
    { find: async () => [{ namespace: 'p-area-1' }] } as never,
    kubernetes as never,
    { decrypt: (v: string) => v } as never,
    {
      usageOf: async () => ({
        users: opts.users ?? [],
        unsure: opts.unsure ?? [],
      }),
    } as never,
    { find: async () => opts.operations ?? [] } as never,
  );
  return { service, kubernetes };
}

const only = async (service: LeftoversService) =>
  (await service.list()).clusters[0];

describe('what deletions left behind', () => {
  it('lists the parts of a deleted or unknown application, and only those', async () => {
    const { service } = build({
      apps: [
        app(LIVE),
        app(DELETED, { deletedAt: longAgo }),
        app(LEAVING, { status: 'deleting' }),
        app(JUST_DELETED, { deletedAt: justNow }),
      ],
      objects: {
        Deployment: [
          object('live', 'p-web', LIVE),
          object('gone', 'p-web', DELETED),
          object('leaving', 'p-web', LEAVING),
          object('just-gone', 'p-web', JUST_DELETED),
          object('nobody', 'p-web'),
        ],
        PersistentVolumeClaim: [object('gone-data', 'p-web', DELETED)],
        Service: [object('stray', 'p-web', UNKNOWN)],
      },
    });
    const out = await only(service);
    expect(out.verified).toBe(true);
    expect(out.leftovers.map((l) => [l.id, l.parts, l.holdsData])).toEqual([
      [DELETED, ['Deployment/gone', 'PersistentVolumeClaim/gone-data'], true],
      [UNKNOWN, ['Service/stray'], null],
    ]);
  });

  it('leaves out the platform, the guests and what has just appeared', async () => {
    const { service } = build({
      spaces: [
        space('p-web', { 'flui.cloud/project': 'pr' }),
        space('flui-system'),
        space('observability', { 'flui.cloud/scope': 'system' }),
        space('p-area-1', { 'flui.cloud/project': 'gone' }),
        space('p-area-2', {
          'flui.cloud/project': 'gone',
          'flui.cloud/sandbox': 'true',
        }),
      ],
      objects: {
        Deployment: [
          object('api', 'flui-system', UNKNOWN),
          object('grafana', 'observability', UNKNOWN),
          object('guest', 'p-area-1', UNKNOWN),
          object('guest', 'p-area-2', UNKNOWN),
          object('new', 'p-web', UNKNOWN, justNow),
        ],
      },
    });
    expect((await only(service)).leftovers).toEqual([]);
  });

  it('lists the space of a load nobody is left to remove, and none that may still go on', async () => {
    const label = { 'flui.cloud/copy-space': 'run1' };
    const { service } = build({
      spaces: [
        space('flui-copy-0123456789', label, daysAgo(3)),
        space('flui-copy-9876543210', label, daysAgo(1)),
      ],
    });
    expect((await only(service)).leftovers).toEqual([
      expect.objectContaining({
        kind: 'copy-space',
        id: 'run1',
        space: 'flui-copy-0123456789',
        holdsData: false,
      }),
    ]);
  });

  it('lists the space of a project that is gone', async () => {
    const { service } = build({
      spaces: [
        space('p-web', { 'flui.cloud/project': 'pr' }),
        space('p-old', { 'flui.cloud/project': 'gone' }),
        space('somebody-elses'),
      ],
    });
    expect((await only(service)).leftovers).toEqual([
      expect.objectContaining({
        kind: 'project-space',
        space: 'p-old',
        holdsData: false,
      }),
    ]);
  });

  it('says that such a space holds data when a volume is still in it', async () => {
    const { service } = build({
      spaces: [space('p-old', { 'flui.cloud/project': 'gone' })],
      objects: { PersistentVolumeClaim: [object('data', 'p-old')] },
    });
    expect((await only(service)).leftovers[0].holdsData).toBe(true);
  });

  it('says a cluster that does not answer was not verified, never that it is clean', async () => {
    const { service } = build({ answers: false });
    const out = await only(service);
    expect(out.verified).toBe(false);
    expect(out.note).toMatch(/Not verified/);
  });

  it('says the same of a cluster it has no key to', async () => {
    const { service } = build({ cluster: { kubeconfigEncrypted: null } });
    expect((await only(service)).verified).toBe(false);
  });

  const db = {
    id: 'i-db',
    displayName: 'shop db',
    status: 'RUNNING',
    applicationIds: [],
    definition: { slug: 'postgresql' },
  };
  const row = { catalogInstallId: 'i-db', applicationId: DELETED, name: 'db' };

  it('lists the database of a deleted application, with the cluster away too', async () => {
    const { service } = build({
      answers: false,
      apps: [app(DELETED, { deletedAt: longAgo })],
      installs: [db],
      services: [row],
    });
    expect((await only(service)).leftovers).toEqual([
      expect.objectContaining({ kind: 'service', id: 'i-db', holdsData: true }),
    ]);
  });

  it('does not list one another application uses, or one already going', async () => {
    const used = build({
      apps: [app(DELETED, { deletedAt: longAgo })],
      installs: [db],
      services: [row],
      users: ['reports'],
    });
    expect((await only(used.service)).leftovers).toEqual([]);
    const going = build({
      apps: [app(DELETED, { deletedAt: longAgo })],
      installs: [{ ...db, status: 'UNINSTALLING' }],
      services: [row],
    });
    expect((await only(going.service)).leftovers).toEqual([]);
  });

  it('lists the database installed only for a catalog app that was removed', async () => {
    const { service } = build({
      installs: [
        db,
        {
          id: 'i-app',
          displayName: 'Umami',
          status: 'UNINSTALLED',
          deletedAt: longAgo,
          applicationIds: [],
          dependencyInstallIds: ['i-db'],
        },
      ],
    });
    expect((await only(service)).leftovers).toEqual([
      expect.objectContaining({ kind: 'service', id: 'i-db' }),
    ]);
  });

  it('lists an install recorded as removed whose applications are active', async () => {
    const { service } = build({
      apps: [app(LIVE), app(LEAVING, { status: 'deleting' })],
      installs: [
        {
          id: 'i-app',
          displayName: 'Umami',
          status: 'UNINSTALLED',
          deletedAt: longAgo,
          applicationIds: [LIVE, LEAVING],
        },
      ],
    });
    expect((await only(service)).leftovers).toEqual([
      expect.objectContaining({
        kind: 'install',
        parts: ['app-1'],
        holdsData: null,
      }),
    ]);
  });

  it('lists the removals an earlier version left open, and only those', async () => {
    const { service } = build({
      apps: [
        app(LEAVING, { status: 'deleting', updatedAt: longAgo }),
        app(LIVE, { status: 'deleting', updatedAt: longAgo }),
        app(DELETED, { status: 'deleting', updatedAt: justNow }),
      ],
      installs: [
        {
          id: 'i-app',
          displayName: 'Umami',
          status: 'UNINSTALLING',
          updatedAt: longAgo,
          applicationIds: [],
        },
      ],
      operations: [{ resourceId: LIVE, metadata: { resumes: true } }],
    });
    expect((await only(service)).leftovers).toEqual([
      expect.objectContaining({ kind: 'stopped-removal', id: LEAVING }),
      expect.objectContaining({ kind: 'stopped-removal', id: 'i-app' }),
    ]);
  });

  it('says so when it cannot tell whether a database is still used', async () => {
    const { service } = build({
      apps: [app(DELETED, { deletedAt: longAgo })],
      installs: [db],
      services: [row],
      unsure: ['a secret value of reports could not be read'],
    });
    expect((await only(service)).leftovers[0].reason).toMatch(
      /cannot tell whether it is still used: a secret value of reports/,
    );
  });

  it('has nothing to delete with', () => {
    const { kubernetes } = build({});
    expect(Object.keys(kubernetes)).toEqual(['listResourcesOrThrow']);
  });
});
