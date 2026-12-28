import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { ApplicationManifestGeneratorService } from '../../applications/services/application-manifest-generator.service';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogSecretGeneratorService } from '../../catalog/services/catalog-secret-generator.service';
import { DbPoolerService } from '../../catalog/services/db-pooler.service';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { WireGuardPeerEntity } from '../../infrastructure/networking/entities/wireguard-peer.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import type { ForeseenAddresses } from '../addresses/instance-addresses.service';
import type { CopyDestination, CopyRemap } from '../core/copy-remap.core';
import type { CopyRefusal, StackSnapshot } from '../core/stack-snapshot.core';
import type { CopyToCheck } from '../services/copy-images.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { SharedDependencyOnCopy, StackEntity } from '../entities/stack.entity';
import { StackCopyReader } from '../services/stack-copy-reader.service';
import { StackCopyService } from '../services/stack-copy.service';

const DAY = new Date('2026-01-01T00:00:00Z');
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

export const STACK_ID = '5a000000-0000-4000-8000-000000000001';
const PROJECT = '5a000000-0000-4000-8000-000000000002';
export const id = (n: number) =>
  `5a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Every secret of the source. None may ever be read anywhere outside its row. */
export const SECRETS = {
  dbPassword: 'pgPass0rdAAAABBBBCCCCDDDDEEEE1111',
  umamiDb: '0123456789abcdef0123456789abcdef',
  umamiApp: 'fedcba9876543210fedcba9876543210',
  umamiTwoFactor: 'a1b2c3d4'.repeat(8),
  umamiAdmin: 'correct horse battery',
  stripe: 'sk_live_4eC39HqLyjWDarjtT1zdp7dc',
  session: 'sEssionSecret0123456789abcdefghi',
  gateway: 'plain-gateway-key-77',
};

export const seal = (value: string) =>
  `sealed:${Buffer.from(value).toString('hex')}`;
export const unseal = (sealed: string) => {
  if (!sealed.startsWith('sealed:')) throw new Error('bad key');
  return Buffer.from(sealed.slice(7), 'hex').toString('utf8');
};
const encryption = { encrypt: seal, decrypt: unseal } as never;

const seed = (name: string) =>
  load(
    readFileSync(
      join(__dirname, `../../catalog/seed/${name}.flui.yaml`),
      'utf8',
    ),
  ) as any;

/**
 * A stack as Flui leaves one: `api` built from a repository with its own
 * PostgreSQL, Umami from the catalog with a database of its own, and a mail
 * server the whole project uses. Two unrelated applications run nearby.
 */
export function copyWorld() {
  const umami = seed('umami');
  const postgres = seed('postgresql');
  const secret = (name: string, value: string, more = {}) => ({
    name,
    value: seal(value),
    secret: true,
    ...more,
  });
  const app = (more: Partial<ApplicationEntity>) =>
    ({
      status: 'running',
      category: 'user',
      kind: 'APPLICATION',
      sourceType: 'docker_image',
      clusterId: 'c1',
      projectId: PROJECT,
      stackId: STACK_ID,
      stackInstanceId: null,
      k8sNamespace: 'p-shop',
      exposure: 'internal',
      replicas: 1,
      resources: {
        cpu: { request: '100m', limit: '1' },
        memory: { request: '128Mi', limit: '512Mi' },
      },
      scaling: { enabled: false },
      volumes: [],
      workloadKind: 'Deployment',
      persistenceScope: 'shared',
      portProtocol: 'http',
      labels: {},
      metadata: {},
      env: [],
      tags: [],
      createdAt: DAY,
      deletedAt: null,
      ...more,
    }) as unknown as ApplicationEntity;

  const db = app({
    id: id(12),
    name: 'postgres',
    slug: 'postgres-q1w2e3-r4t5y6',
    componentName: 'postgres',
    kind: 'BUILDING_BLOCK' as never,
    imageRef: `ghcr.io/flui-cloud/flui-postgres:17-dev@${digest('b')}`,
    sourceConfig: {
      type: 'docker_image',
      imageRef: `ghcr.io/flui-cloud/flui-postgres:17-dev@${digest('b')}`,
      pullPolicy: 'Always',
    },
    workloadKind: 'StatefulSet',
    persistenceScope: 'dedicated',
    port: 5432,
    portProtocol: 'tcp',
    volumes: [
      {
        name: 'data',
        mountPath: '/var/lib/postgresql/data',
        size: '10Gi',
        storageClass: 'local-path',
      },
    ],
    healthProbe: {
      type: 'exec',
      execCommand: ['pg_isready', '-U', 'postgres-q1w2e3'],
    },
    env: [
      { name: 'POSTGRES_DB', value: 'postgres-q1w2e3' },
      { name: 'POSTGRES_USER', value: 'postgres-q1w2e3' },
      secret('POSTGRES_PASSWORD', SECRETS.dbPassword),
      { name: 'FLUI_PG_STANDBY', value: '1' },
      secret(
        'FLUI_CONNECTION_URL',
        `postgresql://postgres-q1w2e3:${SECRETS.dbPassword}@postgres-q1w2e3-r4t5y6-pooler.p-shop.svc.cluster.local:5432/postgres-q1w2e3`,
        { source: 'link' },
      ),
    ],
    pooler: {
      enabled: true,
      mode: 'transaction',
      replicas: 1,
      image: `ghcr.io/x/pgbouncer:1@${digest('c')}`,
      authPasswordEnc: seal('old-auth-password-1'),
      adminPasswordEnc: seal('old-admin-password-1'),
      upstream: { mode: 'local' },
      routed: true,
      enabledAt: DAY.toISOString(),
    } as never,
    labels: {
      'flui.cloud/catalog-app': 'postgresql',
      'flui.cloud/catalog-install': id(22),
      'flui.cloud/db-engine': 'postgres',
      'flui.cloud/attached-to': id(11),
      'flui.cloud/attached-as': 'db',
    },
    metadata: { catalogInstallId: id(22), catalogDefinitionId: id(32) },
  });
  const api = app({
    id: id(11),
    name: 'Shop API',
    slug: 'shop-api-k3x9ab',
    componentName: 'api',
    sourceType: 'git_build' as never,
    imageRef: 'ghcr.io/acme/shop:4f1c2e9',
    sourceConfig: {
      type: 'git_build',
      repositoryId: id(90),
      branch: 'main',
      gitUrl: 'https://oauth2:not-kept@github.com/acme/shop.git',
      commitSha: '4f1c2e9',
    },
    exposure: 'public' as never,
    port: 8080,
    deployOnPush: true,
    replicas: 2,
    startCommand: 'node server.js --self http://shop-api-k3x9ab-svc:8080',
    configFiles: [
      {
        path: '/etc/shop/routes.yaml',
        content:
          'stats: http://umami-a7b8c9-umami-svc.p-shop.svc.cluster.local:3000\nmail: mailhog-m1n2b3-svc.p-shop.svc.cluster.local:1025\n',
      },
    ],
    env: [
      {
        name: 'DATABASE_URL',
        value: '',
        secret: true,
        source: 'link',
        externalSecretRef: {
          secretName: 'postgres-q1w2e3-r4t5y6-secret',
          key: 'FLUI_CONNECTION_URL',
        },
      },
      secret(
        'REPORTS_URL',
        `postgres://umami:${SECRETS.umamiDb}@umami-a7b8c9-db-svc:5432/umami`,
      ),
      secret('SESSION_SECRET', SECRETS.session, { generated: true }),
      secret('STRIPE_KEY', SECRETS.stripe),
      { name: 'GATEWAY_KEY', value: SECRETS.gateway },
      { name: 'PUBLIC_URL', value: 'https://shop.example.com/' },
      { name: 'PARTNER_URL', value: 'https://partner.example.net/v1' },
      { name: 'MAIL_HOST', value: 'mailhog-m1n2b3-svc' },
      { name: 'LOG_LEVEL', value: 'info' },
      { name: 'WEBHOOK_TOKEN', value: '', secret: true, pending: true },
    ],
  });
  const umamiPart = (part: string, n: number, more: object) => {
    const component = umami.spec.components.find((c: any) => c.name === part);
    const { registry, repository, tag } = component.image;
    const imageRef = `${registry}/${repository}:${tag}`;
    return app({
      id: id(n),
      name: `umami-${part}`,
      slug: `umami-a7b8c9-${part}`,
      componentName: `umami-${part}`,
      imageRef,
      sourceConfig: { type: 'docker_image', imageRef } as never,
      port: component.ports[0].internal,
      labels: {
        'flui.cloud/catalog-install': id(21),
        'flui.cloud/composed-component': part,
      },
      metadata: {
        catalogInstallId: id(21),
        catalogDefinitionId: id(31),
        composedComponent: part,
      },
      ...more,
    });
  };
  const umamiDb = umamiPart('db', 13, {
    workloadKind: 'StatefulSet',
    persistenceScope: 'dedicated',
    volumes: [
      { name: 'data', mountPath: '/var/lib/postgresql/data', size: '5Gi' },
    ],
    env: [
      { name: 'POSTGRES_DB', value: 'umami' },
      { name: 'POSTGRES_USER', value: 'umami' },
      secret('POSTGRES_PASSWORD', SECRETS.umamiDb),
      { name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' },
    ],
  });
  const umamiApp = umamiPart('umami', 14, {
    exposure: 'public',
    env: [
      secret(
        'DATABASE_URL',
        `postgresql://umami:${SECRETS.umamiDb}@umami-a7b8c9-db-svc:5432/umami`,
      ),
      secret('APP_SECRET', SECRETS.umamiApp),
      secret('TWO_FACTOR_ENCRYPTION_KEY', SECRETS.umamiTwoFactor),
      secret('UMAMI_ADMIN_PASSWORD', SECRETS.umamiAdmin),
    ],
  });
  const mail = app({
    id: id(41),
    name: 'mailhog',
    slug: 'mailhog-m1n2b3',
    stackId: null,
    port: 1025,
    extraPorts: [{ name: 'web', port: 8025 }],
  });
  const neighbour = app({
    id: id(42),
    name: 'billing',
    slug: 'billing-z9y8x7',
    stackId: null,
    k8sNamespace: 'p-billing',
  });

  const install = (more: object) =>
    ({
      status: 'RUNNING',
      clusterId: 'c1',
      stackId: STACK_ID,
      options: {},
      userInputs: {},
      deletedAt: null,
      ...more,
    }) as unknown as CatalogInstallEntity;
  const tables = {
    stacks: [
      {
        id: STACK_ID,
        name: 'Shop',
        slug: 'shop',
        projectId: PROJECT,
        clusterId: 'c1',
        sharedDependencies: [
          {
            name: 'mail',
            applicationId: mail.id,
            onCopy: SharedDependencyOnCopy.SHARE,
          },
        ],
        deletedAt: null,
      } as unknown as StackEntity,
    ],
    instances: [] as StackInstanceEntity[],
    apps: [api, db, umamiDb, umamiApp, mail, neighbour],
    installs: [
      install({
        id: id(21),
        slug: 'umami-a7b8c9',
        displayName: 'Umami',
        componentName: 'umami',
        catalogAppDefinitionId: id(31),
        resolvedFqdn: 'stats.example.com',
        userInputs: { UMAMI_ADMIN_PASSWORD: '***' },
        definition: {
          id: id(31),
          slug: 'umami',
          version: '3.5',
          ownerUserId: null,
          manifest: umami,
        },
      }),
      install({
        id: id(22),
        slug: 'postgres-q1w2e3',
        displayName: 'postgres',
        componentName: 'postgres',
        catalogAppDefinitionId: id(32),
        options: { pooler: true },
        definition: {
          id: id(32),
          slug: 'postgresql',
          version: '17',
          ownerUserId: null,
          manifest: postgres,
        },
      }),
    ],
    attached: [
      {
        id: id(51),
        applicationId: api.id,
        name: 'db',
        bbApplicationId: db.id,
        catalogInstallId: id(22),
        deletedAt: null,
      } as unknown as ApplicationServiceEntity,
    ],
    revisions: [] as AppRevisionEntity[],
    jobs: [
      {
        id: id(61),
        applicationId: api.id,
        name: 'nightly',
        resourceName: 'shop-api-k3x9ab-nightly',
        schedule: '0 3 * * *',
        command: 'curl http://shop-api-k3x9ab-svc:8080/report',
        timezone: 'Europe/Rome',
        concurrencyPolicy: 'Forbid',
        enabled: true,
        origin: 'manifest',
      } as unknown as ScheduledJobEntity,
    ],
    endpoints: [
      [api.id, 'shop.example.com', 8080],
      [umamiApp.id, 'stats.example.com', 3000],
    ].map(
      ([applicationId, fqdn, k8sServicePort], i) =>
        ({
          id: id(70 + i),
          applicationId,
          fqdn,
          k8sServicePort,
          routePath: '/',
          endpointType: 'public',
          certChallenge: 'http-01',
          hostnameMode: 'domain',
          gatewayConfig: null,
        }) as unknown as AppEndpointEntity,
    ),
    builds: [] as AppBuildEntity[],
    clusters: [
      {
        id: 'c1',
        masterIpAddress: '198.51.100.7',
        masterPrivateIp: '10.0.0.2',
        nodes: [{ ipAddress: '198.51.100.8', serverName: 'shop-worker-1' }],
      },
      {
        id: 'c2',
        masterIpAddress: '198.51.100.9',
        metadata: { byos: { host: '2001:db8:0:0:0:0:0:9' } },
        nodes: [],
      },
    ] as unknown as ClusterEntity[],
    peers: [{ managementIp: '100.64.0.5' }] as WireGuardPeerEntity[],
  };
  tables.apps.forEach((a, i) => {
    a.currentRevisionId = id(80 + i);
    tables.revisions.push({
      id: a.currentRevisionId,
      applicationId: a.id,
      imageRef: a.imageRef,
      imageDigest: a.id === api.id ? digest('a') : null,
      containerImages: null,
      commitSha: a.id === api.id ? '4f1c2e9' : null,
    } as unknown as AppRevisionEntity);
  });

  const of = new Map<unknown, MemoryRepository<object>>([
    [StackEntity, new MemoryRepository(tables.stacks)],
    [StackInstanceEntity, new MemoryRepository(tables.instances)],
    [ApplicationEntity, new MemoryRepository(tables.apps)],
    [CatalogInstallEntity, new MemoryRepository(tables.installs)],
    [ApplicationServiceEntity, new MemoryRepository(tables.attached)],
    [AppRevisionEntity, new MemoryRepository(tables.revisions)],
    [ScheduledJobEntity, new MemoryRepository(tables.jobs)],
    [AppEndpointEntity, new MemoryRepository(tables.endpoints)],
    [AppBuildEntity, new MemoryRepository(tables.builds)],
    [ClusterEntity, new MemoryRepository(tables.clusters)],
    [WireGuardPeerEntity, new MemoryRepository(tables.peers)],
  ]);
  const manager = {
    find: (entity: unknown, query: object) => of.get(entity).find(query),
    findOne: (entity: unknown, query: never) => of.get(entity).findOne(query),
  };
  const levels: string[] = [];
  const reader = new StackCopyReader({
    manager,
    transaction: (level: string, work: (m: unknown) => unknown) => {
      levels.push(level);
      return work(manager);
    },
  } as never);
  const view = { id: STACK_ID, saved: true, partial: false };
  const refusals: { may?: Error } = {};
  /** Applications outside the stack that whoever asks may read. */
  const readable = new Set<string>();
  const secrets = new CatalogSecretGeneratorService();
  const poolers = Object.assign(Object.create(DbPoolerService.prototype), {
    encryption,
    secrets,
  }) as DbPoolerService;
  /** Where the addresses of the copy and what a cluster lacks come from. */
  const place = {
    addressesFor: async (
      _snapshot: unknown,
      { addresses = {} }: CopyDestination,
    ): Promise<ForeseenAddresses> => ({
      addresses,
      refused: [],
      notes: [],
    }),
    check: async (
      _snapshot: StackSnapshot,
      _remap: CopyRemap,
      _requestedBy: string | null,
    ) => ({
      refused: [] as CopyRefusal[],
      notes: [] as string[],
    }),
    imagesFor: async (
      _snapshot: StackSnapshot,
      _copy: CopyToCheck,
      _requestedBy: string | null,
    ) => ({ refused: [] as CopyRefusal[], notes: [] as string[] }),
  };
  const service = new StackCopyService(
    reader,
    { get: async () => view } as never,
    {
      assertCanInProject: async () => {
        if (refusals.may) throw refusals.may;
      },
      filterReadable: async (_user: unknown, apps: ApplicationEntity[]) =>
        apps.filter((a) => readable.has(a.id)),
    } as never,
    encryption,
    new ApplicationManifestGeneratorService(encryption),
    secrets,
    poolers,
    place as never,
  );
  Object.assign(service, { pause: async () => {} });

  const instance = (more: Partial<CopyDestination> = {}): CopyDestination => ({
    kind: 'instance',
    code: 'c0d3x1',
    namespace: 'i-shop-c0d3x1',
    clusterId: 'c1',
    projectId: PROJECT,
    ...more,
  });
  /** Right next to the source: the same project, cluster and space. */
  const clone = (more: Partial<CopyDestination> = {}): CopyDestination => ({
    kind: 'clone',
    code: 'c1on3e',
    namespace: 'p-shop',
    clusterId: 'c1',
    projectId: PROJECT,
    ...more,
  });
  return {
    tables,
    repositories: of,
    api,
    db,
    umamiDb,
    umamiApp,
    mail,
    neighbour,
    service,
    place,
    reader,
    view,
    refusals,
    readable,
    levels,
    instance,
    clone,
    digest,
    secret,
  };
}

export type CopyWorld = ReturnType<typeof copyWorld>;
