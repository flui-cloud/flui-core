jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { WorkflowGeneratorService } from '../../repositories/services/workflow-generator.service';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationDeployService } from '../services/application-deploy.service';
import { ApplicationPromotionService } from './application-promotion.service';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { PreviewBuildEntity } from '../../preview-builds/entities/preview-build.entity';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { ApplicationEntity } from '../entities/application.entity';
import { InspectedImage } from './image-inspection.service';
import { ReleaseCandidateService } from './release-candidate.service';

const HOST = 'api.example.test';
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const COMMIT = 'c'.repeat(40);
const GHCR = 'ghcr.io/acme/shop';
const USER = { userId: 'u1', email: 'u@example.test' } as never;

type Row = Record<string, any>;

const application = (id: string, over: Row = {}): Row => ({
  id,
  name: id,
  slug: id,
  userId: 'owner',
  clusterId: 'c1',
  category: 'user',
  status: ApplicationStatus.RUNNING,
  sourceType: ApplicationSourceType.GIT_BUILD,
  sourceConfig: { type: 'git_build', repositoryId: 'repo', branch: 'main' },
  imageRef: `${GHCR}:old`,
  currentRevisionId: `${id}-r1`,
  desiredImageGeneration: 4,
  port: 3000,
  deployOnPush: false,
  env: [],
  labels: {},
  ...over,
});

const workflow = (buildArgs?: Record<string, string>) =>
  new WorkflowGeneratorService().generateWorkflowV3({
    appSlug: 'staging',
    repoName: 'shop',
    githubOwner: 'acme',
    branchName: 'main',
    fluiAppId: 'staging',
    fluiWebhookUrl: 'https://api.example.test/webhook',
    buildArgs,
  } as never);

/** Two applications of one repository, the real release point, and everything outside faked. */
function world(source: Row = {}, target: Row = {}) {
  const apps: Record<string, Row> = {
    staging: application('staging', { imageRef: `${GHCR}:new`, ...source }),
    shop: application('shop', target),
  };
  const revisions: Row[] = [
    {
      id: 'staging-r1',
      applicationId: 'staging',
      revisionNumber: 7,
      imageRef: `${apps.staging.imageRef}`,
      imageDigest: D1,
      commitSha: COMMIT,
      buildId: 'b7',
      status: ApplicationStatus.RUNNING,
      changeMetadata: {},
    },
    {
      id: 'shop-r1',
      applicationId: 'shop',
      revisionNumber: 3,
      imageRef: apps.shop.imageRef,
      imageDigest: D2,
      status: ApplicationStatus.RUNNING,
      changeMetadata: {},
    },
  ];
  const outside = {
    hidden: [] as string[],
    onlySeen: [] as string[],
    workflow: workflow() as string | null | Error,
    image: { state: 'found', architectures: ['x86'] } as InspectedImage,
    servers: [{ takesNewApps: true, architecture: 'x86' }] as Row[] | null,
    repositories: { repo: 'acme/shop' } as Record<string, string>,
    configuration: null as Row | null,
    copy: jest.fn(async (_copy: object) => undefined),
    tags: {} as Record<string, string>,
    instances: [] as Row[],
    builds: [] as Row[],
    previews: [] as Row[],
  };
  const matches = (row: Row, where: Row): boolean =>
    [where].flat().some((w) =>
      Object.entries(w).every(([key, wanted]: [string, any]) => {
        if (wanted?.type === 'isNull') return (row[key] ?? null) === null;
        if (wanted?.type === 'in') return wanted.value.includes(row[key]);
        return row[key] === wanted;
      }),
    );
  const tableOf = (entity: unknown): Row[] => {
    if (entity === StackInstanceEntity) return outside.instances;
    if (entity === AppBuildEntity) return outside.builds;
    if (entity === PreviewBuildEntity) return outside.previews;
    if (entity === AppRevisionEntity) return revisions;
    return entity === ApplicationEntity ? Object.values(apps) : [];
  };
  const find_ = async (entity: unknown, { where }: Row) =>
    tableOf(entity).filter((row) => matches(row, where));
  const manager = {
    find: find_,
    findOne: async (entity: unknown, options: Row) =>
      (await find_(entity, options))[0] ?? null,
    count: async (entity: unknown, options: Row) =>
      (await find_(entity, options)).length,
  };
  const operations: Row[] = [];
  const add = jest.fn(async (..._args: unknown[]) => undefined);
  const find = async (id: string) =>
    apps[id] && !apps[id].deletedAt ? { ...apps[id] } : null;
  const deploys = Object.assign(
    Object.create(ApplicationDeployService.prototype),
    {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      placementService: { assertFitsOrThrow: jest.fn() },
      applicationService: { findById: find },
      applicationRepository: {
        manager: { findOne: async () => null, find: async () => [] },
        update: jest.fn(async (criteria: Row, patch: Row) => {
          const row = apps[criteria.id];
          if (criteria.desiredImageGeneration !== row.desiredImageGeneration)
            return { affected: 0 };
          Object.assign(row, patch);
          return { affected: 1 };
        }),
      },
      operationRepository: {
        findOne: jest.fn(async ({ where }: Row) =>
          typeof where.operationType === 'string'
            ? (operations
                .filter((o) => o.resourceId === where.resourceId)
                .at(-1) ?? null)
            : null,
        ),
        create: (o: object) => o,
        save: jest.fn(async (o: object) => {
          const saved = { ...o, id: `op${operations.length + 1}` };
          operations.push(saved);
          return saved;
        }),
      },
      revisionRecord: { releasable: async (_a: object, ref: string) => ref },
      deployQueue: { add },
    },
  ) as ApplicationDeployService;
  const findOwnedById = async (id: string) =>
    outside.repositories[id]
      ? {
          userId: 'owner',
          repositoryFullName: outside.repositories[id],
          owner: outside.repositories[id].split('/')[0],
          repositoryName: outside.repositories[id].split('/')[1],
        }
      : null;
  const readWorkflow = jest.fn(async (..._args: unknown[]) => {
    if (outside.workflow instanceof Error) throw outside.workflow;
    return outside.workflow;
  });
  const can = jest.fn(
    async (_user: object, action: string, app: Row) =>
      !outside.hidden.includes(app.id) &&
      (action === 'app:read' || !outside.onlySeen.includes(app.id)),
  );
  const service = new ApplicationPromotionService(
    {
      findByIdLite: find,
      findByIdsLite: async (ids: string[]) =>
        ids.flatMap((id) => (apps[id] ? [apps[id]] : [])),
    } as never,
    {
      findById: async (id: string) =>
        revisions.find((r) => r.id === id) ?? null,
      findByApplicationIdAndRevisionNumber: async (id: string, n: number) =>
        revisions.find(
          (r) => r.applicationId === id && r.revisionNumber === n,
        ) ?? null,
    } as never,
    { findOwnedById } as never,
    {
      can,
      filterReadable: async (_user: object, list: Row[]) =>
        list.filter((app) => !outside.hidden.includes(app.id)),
    } as never,
    deploys,
    {
      imageOf: async (_app: object, r: Row) =>
        r.imageDigest ? `${r.imageRef.split('@')[0]}@${r.imageDigest}` : null,
      configurationAt: async () => outside.configuration,
    } as never,
    { readWorkflow } as never,
    {
      onFluiRegistry: async () => outside.image,
      asPulledBy: async () => outside.image,
    } as never,
    {
      digestOfTag: async (_id: string, tag: string) => outside.tags[tag],
    } as never,
    { copy: outside.copy } as never,
    new ReleaseCandidateService({ manager } as never),
    {
      liveNodeFacts: async () =>
        outside.servers &&
        new Map(outside.servers.map((s, i) => [`n${i + 1}`, s])),
    } as never,
  );
  const jobs = () => add.mock.calls.map((c) => c[1] as Row);
  const promote = (dto: object = {}, sourceId = 'staging', targetId = 'shop') =>
    service.promote(USER, targetId, sourceId, dto);
  const refusals = async (revision?: number) =>
    (await service.preview(USER, 'shop', 'staging', revision)).refusals.map(
      (r) => r.code,
    );
  return {
    service,
    apps,
    revisions,
    outside,
    operations,
    jobs,
    promote,
    refusals,
    readWorkflow,
    can,
  };
}

const onFlui = (id: string, tag = 'abc1234', over: Row = {}) => ({
  imageRegistryHost: HOST,
  imageRef: `${HOST}/apps/${id}:${tag}`,
  ...over,
});

const code = (value: string) => ({ response: { code: value } });

describe('promoting a version of one application to another', () => {
  it('releases the same content through the ordinary release, and says where it is from', async () => {
    const t = world();
    const operation = await t.promote({ digest: D1 });
    const promotedFrom = {
      applicationId: 'staging',
      revisionNumber: 7,
      commitSha: COMMIT,
      digest: D1,
      buildValues: 'none',
    };
    expect(t.jobs()).toEqual([
      expect.objectContaining({
        applicationId: 'shop',
        generation: 5,
        deployType: 'update',
        requestedBy: undefined,
        imageRef: `${GHCR}:new@${D1}`,
        promotedFrom,
      }),
    ]);
    expect(operation.metadata).toMatchObject({ digest: D1, promotedFrom });
    expect(operation.userId).toBe('u1');
    expect(t.apps.shop.imageRef).toBe(`${GHCR}:new@${D1}`);
    expect(t.outside.copy).not.toHaveBeenCalled();
  });

  it('takes a version of the history when asked', async () => {
    const t = world();
    t.revisions.push({
      ...t.revisions[0],
      id: 'staging-r0',
      revisionNumber: 6,
      imageRef: `${GHCR}:older`,
      imageDigest: D2,
    });
    await t.promote({ revisionNumber: 6 });
    expect(t.jobs()[0].imageRef).toBe(`${GHCR}:older@${D2}`);
    expect(t.jobs()[0].promotedFrom.revisionNumber).toBe(6);
  });

  it('changes nothing but the image', async () => {
    const env = [{ name: 'DATABASE_URL', value: 'postgres://prod' }];
    const t = world(
      { env: [{ name: 'DATABASE_URL', value: 'postgres://staging' }] },
      { env, volumes: [{ name: 'data', mountPath: '/data' }] },
    );
    const before = { ...t.apps.shop };
    await t.promote();
    const { imageRef, sourceConfig, status, desiredImageGeneration, ...rest } =
      t.apps.shop;
    expect(before).toMatchObject(rest);
    expect(sourceConfig).toEqual({ ...before.sourceConfig, imageRef });
    expect(JSON.stringify(t.jobs())).not.toContain('postgres://staging');
  });

  it('gives the destination its own copy when both use the registry of the installation', async () => {
    const t = world(onFlui('staging'), onFlui('shop', 'prod111'));
    await t.promote();
    expect(t.outside.copy).toHaveBeenCalledWith({
      from: 'staging',
      to: 'shop',
      digest: D1,
      tag: 'abc1234',
    });
    expect(t.jobs()[0].imageRef).toBe(`${HOST}/apps/shop:abc1234@${D1}`);
  });

  it('leaves alone a tag the destination already uses for something else', async () => {
    const t = world(onFlui('staging'), onFlui('shop', 'prod111'));
    t.outside.tags.abc1234 = D2;
    await t.promote();
    const tag = `promoted-${'1'.repeat(12)}`;
    expect(t.outside.copy).toHaveBeenCalledWith(
      expect.objectContaining({ tag }),
    );
    expect(t.jobs()[0].imageRef).toBe(`${HOST}/apps/shop:${tag}@${D1}`);
  });
});

describe('what cannot be promoted', () => {
  it.each<[string, Row, Row]>([
    ['PART_OF_FLUI', { ownerKind: 'platform' }, {}],
    ['PART_OF_FLUI', {}, { systemProtected: true }],
    ['PART_OF_FLUI', {}, { category: 'system' }],
    ['FROM_CATALOG', { metadata: { catalogInstallId: 'i1' } }, {}],
    ['FROM_CATALOG', {}, { labels: { 'flui.cloud/catalog-app': 'ghost' } }],
    ['TEMPORARY_INSTANCE', {}, { stackInstanceId: 'i1' }],
    ['NOT_ONE_IMAGE', {}, { sourceType: 'helm_chart' }],
    ['APP_BEING_DELETED', { status: ApplicationStatus.DELETING }, {}],
    ['APP_BEING_DELETED', {}, { status: ApplicationStatus.DELETING }],
    ['NO_SUCH_VERSION', { currentRevisionId: null }, {}],
    ['DIFFERENT_PORT', { port: 8080 }, {}],
    ['DIFFERENT_ORIGIN', { sourceType: 'docker_image' }, {}],
    [
      'DIFFERENT_COMPONENT',
      { sourceConfig: { repositoryId: 'repo', subPath: 'api' } },
      { sourceConfig: { repositoryId: 'repo', subPath: 'web' } },
    ],
    [
      'DIFFERENT_COMPONENT',
      { sourceConfig: { repositoryId: 'repo', subPath: 'api' } },
      { sourceType: 'docker_image', imageRef: `${GHCR}/web:1` },
    ],
    [
      'DIFFERENT_REPOSITORY',
      {},
      { sourceConfig: { repositoryId: 'other', branch: 'main' } },
    ],
    [
      'REPOSITORY_UNKNOWN',
      {},
      { sourceConfig: { repositoryId: 'gone', branch: 'main' } },
    ],
    ['DIFFERENT_REGISTRY', onFlui('staging'), {}],
    [
      'DIFFERENT_REGISTRY',
      onFlui('staging'),
      { sourceType: 'docker_image', imageRef: 'nginx:1' },
    ],
    ['IMAGE_NOT_ITS_OWN', onFlui('elsewhere'), onFlui('shop')],
  ])('%s', async (reason, source, target) => {
    const t = world(source, target);
    t.outside.repositories.other = 'acme/billing';
    expect(await t.refusals()).toEqual([reason]);
    await expect(t.promote()).rejects.toMatchObject(code(reason));
    expect(t.jobs()).toEqual([]);
    expect(t.readWorkflow).not.toHaveBeenCalled();
  });

  it('is an application to itself', async () => {
    const t = world();
    await expect(t.promote({}, 'shop')).rejects.toMatchObject(
      code('SAME_APPLICATION'),
    );
  });

  it('is a version that does not exist, or whose exact image is not known', async () => {
    const t = world();
    expect(await t.refusals(99)).toEqual(['NO_SUCH_VERSION']);
    t.revisions[0].imageDigest = null;
    expect(await t.refusals()).toEqual(['DIGEST_UNKNOWN']);
    await expect(t.promote({ digest: D1 })).rejects.toMatchObject(
      code('DIGEST_UNKNOWN'),
    );
  });

  it('is an image built with values of its environment: names them, not their values', async () => {
    const t = world();
    t.outside.workflow = workflow({
      API_URL: 'https://staging.example.test',
      KEY: 'hunter2',
    });
    const preview = await t.service.preview(USER, 'shop', 'staging');
    expect(preview.refusals).toEqual([
      expect.objectContaining({
        code: 'BUILD_VALUES',
        message: expect.stringContaining('(API_URL, KEY)'),
      }),
    ]);
    expect(JSON.stringify(preview)).not.toMatch(/hunter2|staging\.example/);
    await expect(
      t.promote({ acceptUnknownBuildValues: true }),
    ).rejects.toMatchObject(code('BUILD_VALUES'));
    expect(t.readWorkflow.mock.calls[0].slice(1, 4)).toEqual([
      'acme',
      'shop',
      COMMIT,
    ]);
  });

  it.each<[string, InspectedImage]>([
    ['IMAGE_GONE', { state: 'gone' }],
    ['IMAGE_NOT_READABLE', { state: 'denied' }],
    ['IMAGE_NOT_CHECKED', { state: 'no-answer' }],
    ['DIFFERENT_ARCHITECTURE', { state: 'found', architectures: ['arm'] }],
  ])('is an image that would not run there: %s', async (reason, image) => {
    const t = world();
    t.outside.image = image;
    await expect(t.promote()).rejects.toMatchObject(code(reason));
    expect(t.jobs()).toEqual([]);
  });

  it('looks only at the server the destination is kept on', async () => {
    const t = world({}, { dedicatedNodeName: 'n2' });
    t.outside.servers = [
      { takesNewApps: true, architecture: 'x86' },
      { takesNewApps: false, architecture: 'arm' },
    ];
    expect(await t.refusals()).toEqual(['DIFFERENT_ARCHITECTURE']);
  });

  it('compares the port that version had, not the one set since', async () => {
    const t = world({ port: 3000 });
    t.outside.configuration = { port: 8080 };
    expect(await t.refusals()).toEqual(['DIFFERENT_PORT']);
  });
});

describe('an image Flui cannot vouch for', () => {
  it.each<[string, (t: ReturnType<typeof world>) => void]>([
    ['GitHub does not answer', (t) => (t.outside.workflow = new Error('503'))],
    ['the commit has no workflow', (t) => (t.outside.workflow = null)],
    ['the build is not on record', (t) => (t.revisions[0].buildId = null)],
    [
      'it was not built by Flui',
      (t) => {
        t.apps.staging.sourceType = 'docker_image';
        t.apps.shop.sourceType = 'docker_image';
      },
    ],
  ])('waits for a person when %s', async (_why, change) => {
    const t = world();
    change(t);
    const preview = await t.service.preview(USER, 'shop', 'staging');
    expect(preview).toMatchObject({
      possible: true,
      confirmation: {
        code: 'BUILD_VALUES_UNKNOWN',
        message: expect.stringContaining('does not know'),
      },
    });
    await expect(t.promote()).rejects.toMatchObject(
      code('BUILD_VALUES_UNKNOWN'),
    );
    expect(t.jobs()).toEqual([]);
    await t.promote({ acceptUnknownBuildValues: true });
    expect(t.jobs()[0].promotedFrom.buildValues).toBe('unknown');
  });

  it('stays unknown when it is promoted again, whatever the workflow in between says', async () => {
    const t = world();
    const promotedFrom = { buildValues: 'unknown' };
    t.revisions[0].changeMetadata = { promotedFrom };
    const { confirmation } = await t.service.preview(USER, 'shop', 'staging');
    expect(confirmation?.code).toBe('BUILD_VALUES_UNKNOWN');
    promotedFrom.buildValues = 'none';
    const again = await t.service.preview(USER, 'shop', 'staging');
    expect(again.confirmation).toBeNull();
    expect(t.readWorkflow).not.toHaveBeenCalled();
  });
});

describe('who may promote', () => {
  it('answers the same for an application one cannot see and one that does not exist', async () => {
    const t = world({ ownerKind: 'platform' });
    t.outside.hidden = ['staging'];
    const messages: string[] = [];
    for (const id of ['staging', 'nowhere']) {
      for (const call of [
        () => t.promote({}, id),
        () => t.service.preview(USER, 'shop', id),
      ]) {
        const error = await call().catch((e: Error & { status: number }) => e);
        expect(error).toMatchObject({ status: 404 });
        messages.push((error as Error).message.replace(id, 'X'));
      }
    }
    expect(new Set(messages).size).toBe(1);
    expect(t.can.mock.calls.every(([, action]) => action === 'app:read')).toBe(
      true,
    );
  });

  it('hands over no image of an application one can only look at', async () => {
    const t = world();
    t.outside.onlySeen.push('staging');
    expect(await t.refusals()).toEqual(['SOURCE_NOT_ALLOWED']);
    await expect(t.promote({ digest: D1 })).rejects.toMatchObject({
      status: 403,
      ...code('SOURCE_NOT_ALLOWED'),
    });
    expect(t.jobs()).toEqual([]);
    expect(t.outside.copy).not.toHaveBeenCalled();
    expect(t.readWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a key whose scopes do not read applications before looking', async () => {
    const t = world();
    const user = { userId: 'u1', scopes: ['mcp:cost:read'] } as never;
    await expect(
      t.service.promote(user, 'shop', 'nowhere', {}),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('names where a version came from only to who may see it', async () => {
    const t = world();
    const revisions = () =>
      [{ promotedFrom: { applicationId: 'staging' } }, {}] as never[];
    const [seen] = await t.service.nameOrigins(USER, revisions());
    expect(seen.promotedFrom?.applicationName).toBe('staging');
    t.outside.hidden = ['staging'];
    const [unseen] = await t.service.nameOrigins(USER, revisions());
    expect(unseen.promotedFrom?.applicationName).toBeUndefined();
  });
});

describe('when something else happens meanwhile', () => {
  it('lets one of two different promotions through and tells the other', async () => {
    const t = world();
    t.apps.other = application('other', { currentRevisionId: 'other-r1' });
    t.revisions.push({
      ...t.revisions[0],
      id: 'other-r1',
      applicationId: 'other',
      imageDigest: D2,
    });
    const results = await Promise.allSettled([
      t.promote(),
      t.promote({}, 'other'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const lost = results.find((r) => r.status === 'rejected');
    expect((lost as PromiseRejectedResult).reason).toMatchObject(
      code('NEWER_RELEASE'),
    );
    expect(t.jobs()).toHaveLength(1);
    expect(t.apps.shop.imageRef).toBe(t.jobs()[0].imageRef);
  });

  it('refuses when another release starts while it looks at the image', async () => {
    const t = world(onFlui('staging'), onFlui('shop'));
    t.outside.copy.mockImplementation(async () => {
      t.apps.shop.desiredImageGeneration++;
    });
    await expect(t.promote()).rejects.toMatchObject(code('NEWER_RELEASE'));
    expect(t.jobs()).toEqual([]);
  });

  it('takes the place of a release already running, and says so first', async () => {
    const t = world({}, { status: ApplicationStatus.UPDATING });
    const { warnings } = await t.service.preview(USER, 'shop', 'staging');
    expect(warnings).toEqual([
      'A release of shop is in progress: this one would take its place.',
    ]);
    await t.promote();
    expect(t.jobs()[0].generation).toBe(5);
  });

  it('refuses when the version in use is not the one that was shown', async () => {
    const t = world();
    await expect(t.promote({ digest: D2 })).rejects.toMatchObject(
      code('VERSION_CHANGED'),
    );
  });

  it('releases nothing when the source goes away before its image was copied', async () => {
    const t = world(onFlui('staging'), onFlui('shop'));
    t.outside.copy.mockImplementation(async () => {
      t.apps.staging.deletedAt = new Date();
      t.outside.image = { state: 'gone' };
      throw new Error('404');
    });
    await expect(t.promote()).rejects.toMatchObject(code('IMAGE_GONE'));
    expect(t.jobs()).toEqual([]);
    expect(t.apps.shop.imageRef).toBe(`${HOST}/apps/shop:abc1234`);
  });

  it('goes ahead when the source goes away once the copy is there', async () => {
    const t = world(onFlui('staging'), onFlui('shop'));
    t.outside.copy.mockImplementation(async () => {
      t.apps.staging.deletedAt = new Date();
    });
    await t.promote();
    expect(t.jobs()).toHaveLength(1);
  });

  it('asks to try again when the copy fails with the image still there', async () => {
    const t = world(onFlui('staging'), onFlui('shop'));
    t.outside.copy.mockRejectedValue(new Error('HTTP 500 at 10.0.0.1'));
    const error = await t.promote().catch((e: Error) => e);
    expect(error).toMatchObject({ status: 503 });
    expect((error as Error).message).not.toContain('10.0.0.1');
  });

  it('releases nothing on a destination that starts being deleted', async () => {
    const t = world(onFlui('staging'), onFlui('shop'));
    t.outside.copy.mockImplementation(async () => {
      t.apps.shop.status = ApplicationStatus.DELETING;
    });
    await expect(t.promote()).rejects.toMatchObject(code('APP_BEING_DELETED'));
    expect(t.jobs()).toEqual([]);
  });
});

describe('what the preview says', () => {
  it('shows both versions, what stays different by name, and changes nothing', async () => {
    const t = world(
      {
        env: [
          { name: 'DATABASE_URL', value: 'one' },
          { name: 'FEATURE_X', value: 'on', secret: true },
        ],
        replicas: 1,
      },
      {
        env: [
          { name: 'DATABASE_URL', value: 'two' },
          { name: 'SENTRY', value: 'dsn' },
        ],
        replicas: 3,
        deployOnPush: true,
      },
    );
    const preview = await t.service.preview(USER, 'shop', 'staging');
    expect(preview).toMatchObject({
      possible: true,
      confirmation: null,
      from: {
        id: 'staging',
        version: { revisionNumber: 7, digest: D1, commitSha: COMMIT },
      },
      to: { id: 'shop', version: { revisionNumber: 3, digest: D2 } },
      differences: {
        variablesOnlyOnSource: ['FEATURE_X'],
        variablesOnlyHere: ['SENTRY'],
        settings: ['number of copies'],
      },
      warnings: [
        'staging has variables that shop does not: FEATURE_X. They are not copied.',
        'shop releases every push to its branch, so the next one replaces this version.',
      ],
      noted: [{ code: 'VARIABLES_MISSING' }, { code: 'REPLACED_ON_PUSH' }],
    });
    expect(preview.keeps).toEqual(
      expect.arrayContaining(['variables', 'volumes', 'configuration files']),
    );
    expect(JSON.stringify(preview)).not.toMatch(/"(one|two|dsn|on)"/);
    expect(t.jobs()).toEqual([]);
  });

  it('says what it could not check', async () => {
    const t = world(
      { sourceType: 'docker_image', imageRef: 'quay.io/acme/shop:1' },
      {
        sourceType: 'docker_image',
        imageRef: 'quay.io/acme/shop:0',
        port: null,
      },
    );
    t.outside.image = { state: 'not-asked', registry: 'quay.io' };
    t.outside.servers = null;
    const { warnings, noted } = await t.service.preview(
      USER,
      'shop',
      'staging',
    );
    expect(noted.map(({ code }) => code)).toEqual([
      'PORT_UNKNOWN',
      'DOWNLOAD_NOT_CHECKED',
      'SERVERS_NOT_COMPARED',
    ]);
    expect(warnings).toEqual([
      'Flui does not know the port of both applications, so it could not compare them.',
      'Flui did not ask quay.io whether shop can download this image.',
      'Flui could not compare what the image runs on with the servers of shop.',
    ]);
  });
});

it('does not compare names that are only where Flui keeps each application', async () => {
  const image = { sourceType: ApplicationSourceType.DOCKER_IMAGE };
  const t = world(onFlui('staging', 'v1', image), onFlui('shop', 'v0', image));
  const { possible, warnings } = await t.service.preview(
    USER,
    'shop',
    'staging',
  );
  expect(possible).toBe(true);
  expect(warnings.join()).not.toContain(HOST);
});

describe('a version tried in a temporary instance', () => {
  const MAIN = [
    {
      component: 'shop',
      from: 'branch',
      ref: 'main',
      image: { ref: `${GHCR}:new@${D1}`, digest: D1 },
    },
  ];
  const built = (over: Row = {}): Row => ({
    applicationId: 'shop',
    status: 'COMPLETED',
    imageDigest: D1,
    event: 'push',
    ...over,
  });
  const tried = (over: Row = {}, source: Row = {}, target: Row = {}) => {
    const t = world(
      { stackInstanceId: 'i1', componentName: 'shop', ...source },
      { stackId: 'st1', componentName: 'shop', ...target },
    );
    t.outside.instances.push({
      id: 'i1',
      code: 'k3x9q2',
      stackId: 'st1',
      stack: { name: 'Shop' },
      state: 'ready',
      versions: MAIN,
      ...over,
    });
    t.outside.builds.push(built());
    // Whoever tried it neither built it nor is on record as its builder.
    Object.assign(t.revisions[0], { buildId: null, commitSha: null });
    return t;
  };

  it('is released on the permanent application with the same content, and says where it was tried', async () => {
    const t = tried();
    const preview = await t.service.preview(USER, 'shop', 'staging');
    expect(preview).toMatchObject({
      possible: true,
      refusals: [],
      confirmation: null,
      alsoToRelease: [],
    });
    await t.promote({ digest: preview.from.version.digest });
    const [job] = t.jobs();
    expect(job.imageRef.split('@')[1]).toBe(D1);
    expect(job.promotedFrom).toMatchObject({
      applicationId: 'staging',
      digest: D1,
      buildValues: 'none',
      temporaryInstance: 'k3x9q2',
    });
  });

  it('is released from one that is asleep', async () => {
    expect(await tried({ state: 'asleep' }).refusals()).toEqual([]);
  });

  it('is copied into the repository of the permanent one on the own registry', async () => {
    const t = tried({}, onFlui('staging'), onFlui('shop', 'old'));
    await t.promote();
    expect(t.outside.copy).toHaveBeenCalledWith({
      from: 'staging',
      to: 'shop',
      digest: D1,
      tag: 'abc1234',
    });
    expect(t.jobs()[0].imageRef).toBe(`${HOST}/apps/shop:abc1234@${D1}`);
  });

  it.each<[string, Row, Row]>([
    ['ANOTHER_STACK', {}, { stackId: 'st2' }],
    ['ANOTHER_STACK', {}, { stackId: null }],
    ['ANOTHER_STACK', { stackId: null }, { stackId: null }],
    ['INSTANCE_NOT_READY', { state: 'preparing' }, {}],
    ['INSTANCE_NOT_READY', { state: 'needs_check' }, {}],
    ['INSTANCE_NOT_READY', { state: 'removing' }, {}],
    [
      'FROM_PULL_REQUEST',
      { versions: [{ ...MAIN[0], from: 'pull_request', ref: '42' }] },
      {},
    ],
  ])('is refused with %s', async (reason, instance, target) => {
    const t = tried(instance, {}, target);
    expect(await t.refusals()).toEqual([reason]);
    await expect(t.promote()).rejects.toMatchObject(code(reason));
    expect(t.jobs()).toEqual([]);
  });

  it('is refused when a pull request built the image, however it was asked for', async () => {
    const byDigest = [{ ...MAIN[0], from: 'artifact', ref: D1 }];
    const preview = tried({ versions: byDigest });
    preview.outside.builds.length = 0;
    preview.outside.previews.push({ imageDigest: D1, pullRequest: 42 });
    expect(await preview.refusals()).toEqual(['FROM_PULL_REQUEST']);

    const fork = tried({ versions: byDigest });
    fork.outside.builds.length = 0;
    fork.outside.previews.push({
      imageDigest: D1,
      pullRequest: 42,
      event: 'workflow_dispatch',
      fork: true,
    });
    expect(await fork.refusals()).toEqual(['FROM_PULL_REQUEST']);

    const build = tried({ versions: byDigest });
    build.outside.builds[0].event = 'pull_request';
    expect(await build.refusals()).toEqual(['FROM_PULL_REQUEST']);

    const branch = tried();
    branch.outside.builds.length = 0;
    branch.outside.previews.push({
      imageDigest: D1,
      pullRequest: null,
      event: 'workflow_dispatch',
    });
    expect(await branch.refusals()).toEqual([]);
  });

  it('asks first when nobody knows how the image was built', async () => {
    const t = tried();
    t.outside.builds.length = 0;
    await expect(t.promote()).rejects.toMatchObject(
      code('BUILD_VALUES_UNKNOWN'),
    );
    await t.promote({ acceptUnknownBuildValues: true });
    expect(t.jobs()[0].promotedFrom.buildValues).toBe('unknown');
  });

  it('is only the version the instance runs now', async () => {
    const t = tried();
    t.revisions.push({
      ...t.revisions[0],
      id: 'staging-r0',
      revisionNumber: 6,
      imageDigest: D1,
    });
    expect(await t.refusals(6)).toEqual(['NOT_THE_TRIED_VERSION']);
    expect(await t.refusals(7)).toEqual([]);
  });

  it('needs the permission on both, and never goes into an instance', async () => {
    const t = tried();
    t.outside.onlySeen.push('staging');
    await expect(t.promote()).rejects.toMatchObject(code('SOURCE_NOT_ALLOWED'));
    await expect(tried().promote({}, 'shop', 'staging')).rejects.toMatchObject(
      code('TEMPORARY_INSTANCE'),
    );
  });

  it('says which components it was tried with are still to be released', async () => {
    const t = tried();
    for (const [id, over, imageDigest] of [
      ['api-i', { stackInstanceId: 'i1', componentName: 'api' }, D1],
      ['api', { stackId: 'st1', componentName: 'api' }, D2],
      ['db-i', { stackInstanceId: 'i1', componentName: 'db' }, D2],
      ['db', { stackId: 'st1', componentName: 'db' }, D2],
    ] as Array<[string, Row, string]>) {
      t.apps[id] = application(id, over);
      t.revisions.push({ id: `${id}-r1`, applicationId: id, imageDigest });
    }
    const preview = await t.service.preview(USER, 'shop', 'staging');
    expect(preview.alsoToRelease).toEqual([
      { fromApplicationId: 'api-i', applicationId: 'api', name: 'api' },
    ]);
    expect(preview.noted.map((n) => n.message)).toEqual(preview.warnings);
    expect(preview.noted[0].code).toBe('OTHERS_NOT_RELEASED');
    expect(preview.warnings[0]).toMatch(
      /tried with other versions of api .* releases shop only/,
    );
    t.outside.hidden.push('api');
    const hidden = await t.service.preview(USER, 'shop', 'staging');
    expect(hidden.alsoToRelease).toEqual([]);
    expect(hidden.warnings.join()).not.toMatch(/api/);
  });
});
