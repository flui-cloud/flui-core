import { BlockUsageService } from './block-usage.service';

const block = (over: object = {}) =>
  ({
    id: 'i-db',
    displayName: 'shop db',
    clusterId: 'c1',
    status: 'RUNNING',
    applicationIds: ['pg'],
    ...over,
  }) as never;

const pg = {
  id: 'pg',
  name: 'pg',
  slug: 'pg-ab12',
  k8sNamespace: 'p-web',
  clusterId: 'c1',
  status: 'running',
  env: [],
};
const reports = {
  id: 'reports',
  name: 'reports',
  slug: 'reports',
  k8sNamespace: 'p-web',
  clusterId: 'c1',
  status: 'running',
  env: [],
};

function build(opts: {
  apps?: any[];
  labelled?: Record<string, any[]>;
  installs?: Record<string, any>;
  endpoints?: any[];
  scheduled?: any[];
  links?: any[];
  neighbourInstalls?: any[];
  neighbours?: () => Promise<any[]>;
}) {
  const apps = opts.apps ?? [pg];
  return new BlockUsageService(
    {
      findByIdsLite: async (ids: string[]) =>
        apps.filter((a) => ids.includes(a.id)),
      findByCatalogInstall: async (id: string) => opts.labelled?.[id] ?? [],
      findByClusterId:
        opts.neighbours ??
        (async (clusterId: string) =>
          apps.filter((a) => a.clusterId === clusterId)),
    } as never,
    {
      findById: async (id: string) => opts.installs?.[id] ?? null,
      listByCluster: async () => opts.neighbourInstalls ?? [],
    } as never,
    {
      decrypt: () => {
        throw new Error('Failed to decrypt data');
      },
    } as never,
    {
      find: async (entity: { name: string }) =>
        ({
          AppEndpointEntity: opts.endpoints,
          ScheduledJobEntity: opts.scheduled,
          DbReplicationLinkEntity: opts.links,
        })[entity.name] ?? [],
    } as never,
  );
}

describe('who uses a database', () => {
  it('says nobody only when it could look', async () => {
    const service = build({ apps: [pg, reports] });
    expect(await service.usageOf(block())).toEqual({ users: [], unsure: [] });
  });

  it('does not know when a secret of another application cannot be opened', async () => {
    const sealed = Buffer.alloc(80, 7).toString('base64');
    const env = [{ name: 'URL', secret: true, value: sealed }];
    const usage = await build({ apps: [pg, { ...reports, env }] }).usageOf(
      block(),
    );
    expect(usage.users).toEqual([]);
    expect(usage.unsure).toEqual([expect.stringContaining('reports')]);
  });

  it('does not know when what runs behind it is not on record', async () => {
    const empty = block({ applicationIds: [] });
    expect((await build({ apps: [] }).usageOf(empty)).unsure).toHaveLength(1);
    expect((await build({ apps: [] }).usageOf(block())).unsure).toHaveLength(1);
  });

  it('finds it by its label when the record has no id', async () => {
    const env = [{ name: 'H', value: 'pg-ab12-svc' }];
    const usage = await build({
      apps: [{ ...reports, env }],
      labelled: { 'i-db': [pg] },
    }).usageOf(block({ applicationIds: [] }));
    expect(usage).toEqual({ users: ['reports'], unsure: [] });
  });

  it('knows nobody uses one that is still being set up', async () => {
    const usage = await build({ apps: [] }).usageOf(
      block({ applicationIds: [], status: 'INSTALLING' }),
    );
    expect(usage).toEqual({ users: [], unsure: [] });
  });

  it('does not know when it also answers at a public address', async () => {
    const usage = await build({
      endpoints: [{ fqdn: 'search.example.com' }],
    }).usageOf(block());
    expect(usage.unsure).toEqual([
      expect.stringContaining('search.example.com'),
    ]);
  });

  it('does not count on another deletion that is not finished', async () => {
    const env = [{ name: 'H', value: 'pg-ab12-svc' }];
    const usage = await build({
      apps: [pg, { ...reports, env, status: 'deleting' }],
    }).usageOf(block());
    expect(usage.unsure).toEqual([
      expect.stringMatching(/reports uses it and is not deleted yet/),
    ]);
  });

  it('sees one that only a scheduled command of another application reaches', async () => {
    const usage = await build({
      apps: [pg, reports],
      scheduled: [
        { applicationId: 'reports', command: 'pg_dump -h pg-ab12-svc' },
      ],
    }).usageOf(block());
    expect(usage.users).toEqual(['reports']);
  });

  it('does not take one that is being copied for unused', async () => {
    const usage = await build({
      links: [{ srcAppId: 'pg', dstAppId: 'other' }],
    }).usageOf(block());
    expect(usage.unsure).toEqual([expect.stringMatching(/being copied/)]);
  });

  it('counts an install that chose to reuse it before it has an application', async () => {
    const usage = await build({
      neighbourInstalls: [
        {
          id: 'i-new',
          displayName: 'Umami',
          status: 'INSTALLING',
          dependencyChoices: [{ existingApplicationId: 'pg' }],
        },
      ],
    }).usageOf(block());
    expect(usage.users).toEqual(['Umami']);
  });

  it('fails rather than answering when the neighbours cannot be read', async () => {
    const service = build({
      neighbours: async () => {
        throw new Error('connection terminated');
      },
    });
    await expect(service.usageOf(block())).rejects.toThrow('terminated');
  });
});

describe('the databases installed only for an install', () => {
  const shop = { id: 'i-shop', dependencyInstallIds: ['i-db'] } as never;

  it('names one whose install is not on record while its application runs', async () => {
    const [service] = await build({
      apps: [],
      labelled: { 'i-db': [pg] },
    }).dependenciesOf(shop);
    expect(service).toMatchObject({ name: 'pg', catalogInstallId: 'i-db' });
    expect(service.unsure).toHaveLength(1);
  });

  it('leaves out one that is really gone', async () => {
    expect(await build({ apps: [] }).dependenciesOf(shop)).toEqual([]);
  });
});
