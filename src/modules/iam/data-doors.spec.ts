jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { Type } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common/enums/request-method.enum';
import {
  DATA_DOOR_CHECKED_ON_KEY,
  DATA_DOOR_KEY,
} from './decorators/data-door.decorator';
import { AppAccessGuard } from '../applications/guards/app-access.guard';
import { INSTALLATION_KEYS_KEY } from './decorators/installation-keys.decorator';
import { AppOwnershipGuard } from '../database-console/guards/app-ownership.guard';
import { CacheConsoleController } from '../database-console/controllers/cache-console.controller';
import { DbBackupController } from '../database-console/controllers/db-backup.controller';
import { DbConsoleController } from '../database-console/controllers/db-console.controller';
import { DbDiskController } from '../database-console/controllers/db-disk.controller';
import { DbPitrController } from '../database-console/controllers/db-pitr.controller';
import { DbSessionsController } from '../database-console/controllers/db-sessions.controller';
import { DbPoolerClientsController } from '../database-console/controllers/db-pooler-clients.controller';
import { DocumentConsoleController } from '../database-console/controllers/document-console.controller';
import { FulltextConsoleController } from '../database-console/controllers/fulltext-console.controller';
import { KafkaConsoleController } from '../database-console/controllers/kafka-console.controller';
import { KvConsoleController } from '../database-console/controllers/kv-console.controller';
import { MessagingConsoleController } from '../database-console/controllers/messaging-console.controller';
import { ObjectStoreConsoleController } from '../database-console/controllers/object-store-console.controller';
import { SearchConsoleController } from '../database-console/controllers/search-console.controller';
import { SecretsConsoleController } from '../database-console/controllers/secrets-console.controller';
import { SystemDbController } from '../database-console/controllers/system-db.controller';
import { ApplicationLogsController } from '../observability/controllers/application-logs.controller';
import { ServerMetricsController } from '../observability/controllers/server-metrics.controller';
import { ScheduledJobsController } from '../applications/controllers/scheduled-jobs.controller';
import { InfrastructureOperationsController } from '../infrastructure/operations/infrastructure-operations.controller';
import { PlatformComponentsController } from '../infrastructure/platform-components/controllers/platform-components.controller';
import { CrashDiagnosesController } from '../scaling/controllers/crash-diagnoses.controller';
import { PodDebugController } from '../scaling/controllers/pod-debug.controller';
import { VariablesController } from '../applications/controllers/variables.controller';
import { AppBuildsController } from '../app-builds/app-builds.controller';
import { StandaloneBuildsController } from '../app-builds/controllers/standalone-builds.controller';
import { RestoreJobsController } from '../backups/controllers/restore-jobs.controller';
import { BackupArtifactsController } from '../backups/controllers/backup-artifacts.controller';
import { ApplicationSnapshotsController } from '../applications/controllers/application-snapshots.controller';
import { DbLifecycleController } from '../db-lifecycle/controllers/db-lifecycle.controller';
import { DbMigrationController } from '../db-lifecycle/controllers/db-migration.controller';
import { AppMigrationController } from '../app-migration/controllers/app-migration.controller';
import { FullMigrationController } from '../full-migration/controllers/full-migration.controller';
import { ClustersController } from '../infrastructure/clusters/clusters.controller';
import { AdoptionController } from '../adoption/adoption.controller';
import { ServersController } from '../infrastructure/servers/servers.controller';
import { BackupPoliciesController } from '../backups/controllers/backup-policies.controller';
import { BackupDestinationsController } from '../backups/controllers/backup-destinations.controller';
import { QuickSetupController } from '../backups/controllers/quick-setup.controller';
import { PlatformStorageAccessController } from '../backups/controllers/platform-storage-access.controller';
import { BackupJobsController } from '../backups/controllers/backup-jobs.controller';
import { GatewayController } from '../applications/controllers/gateway.controller';
import { ClusterDnsZoneController } from '../dns/controllers/cluster-dns-zone.controller';
import { DnsZoneController } from '../dns/controllers/dns-zone.controller';
import { HetznerObjectStorageConnectionController } from '../providers/implementations/hetzner/object-storage/hetzner-object-storage-connection.controller';
import { ScalewayObjectStorageConnectionController } from '../providers/implementations/scaleway/object-storage/scaleway-object-storage-connection.controller';
import { DnsKeyController } from '../dns/controllers/dns-key.controller';
import { ManagementController } from '../management/controllers/management.controller';
import { StackInstanceController } from '../stacks/controllers/stack-instance.controller';
import { MailConnectionsController } from '../mail/controllers/mail-connections.controller';
import { REQUIRED_PERMISSION_KEY } from './decorators/require-permission.decorator';
import { IAM_PERMISSION } from './constants/iam-permissions';

type Controller = Type<unknown>;

function isDoor(controller: Controller, method: string): boolean {
  const handler = (controller.prototype as Record<string, unknown>)[method];
  if (typeof handler !== 'function') {
    throw new Error(`${controller.name}.${method} does not exist`);
  }
  return (
    Reflect.getMetadata(DATA_DOOR_KEY, handler) === true ||
    Reflect.getMetadata(DATA_DOOR_KEY, controller) === true
  );
}

function routesOf(controller: Controller): string[] {
  return Object.getOwnPropertyNames(controller.prototype).filter((name) => {
    const fn = (controller.prototype as Record<string, unknown>)[name];
    return (
      typeof fn === 'function' &&
      Reflect.getMetadata(METHOD_METADATA, fn) !== undefined
    );
  });
}

const WHOLE_CONTROLLERS: Controller[] = [
  CacheConsoleController,
  DbBackupController,
  DbConsoleController,
  DbDiskController,
  DbPitrController,
  DbSessionsController,
  DbPoolerClientsController,
  DocumentConsoleController,
  FulltextConsoleController,
  KafkaConsoleController,
  KvConsoleController,
  MessagingConsoleController,
  ObjectStoreConsoleController,
  SearchConsoleController,
  SecretsConsoleController,
  SystemDbController,
  PodDebugController,
  RestoreJobsController,
  BackupArtifactsController,
  PlatformStorageAccessController,
  DbLifecycleController,
];

const DOOR_ROUTES: [Controller, string][] = [
  [ApplicationLogsController, 'lokiDebug'],
  [ApplicationLogsController, 'logSources'],
  [ApplicationLogsController, 'getAppLogs'],
  [ApplicationLogsController, 'getApplicationLogs'],
  [ServerMetricsController, 'getClusterLogs'],
  [ServerMetricsController, 'getClusterErrorLogs'],
  [ScheduledJobsController, 'runLogs'],
  [PlatformComponentsController, 'getPodLogs'],
  [CrashDiagnosesController, 'list'],
  [CrashDiagnosesController, 'getOne'],
  [VariablesController, 'getAppVariables'],
  [VariablesController, 'upsertAppVariables'],
  [VariablesController, 'listClusterVariables'],
  [VariablesController, 'getClusterVariables'],
  [VariablesController, 'upsertClusterVariables'],
  [AppBuildsController, 'listBuilds'],
  [AppBuildsController, 'getLatestBuild'],
  [AppBuildsController, 'getBuild'],
  [AppBuildsController, 'refreshBuild'],
  [StandaloneBuildsController, 'getBuild'],
  [ApplicationSnapshotsController, 'restoreSnapshot'],
  [ApplicationSnapshotsController, 'swapVolume'],
  [ApplicationSnapshotsController, 'createBackup'],
  [ApplicationSnapshotsController, 'browseVolumeBackup'],
  [ApplicationSnapshotsController, 'restoreVolumeBackup'],
  [ApplicationSnapshotsController, 'restoreVolumeBackupFiles'],
  [AppMigrationController, 'create'],
  [AppMigrationController, 'cutover'],
  [AppMigrationController, 'destroySource'],
  [FullMigrationController, 'create'],
  [FullMigrationController, 'cutover'],
  [FullMigrationController, 'destroySource'],
  [DbMigrationController, 'create'],
  [DbMigrationController, 'cutover'],
  [ClustersController, 'recoverAccess'],
  [ClustersController, 'rebuild'],
  [AdoptionController, 'issueToken'],
  [GatewayController, 'listRoutes'],
  [GatewayController, 'compiled'],
  ...COPY_OUT_AND_REPOINT_DOORS(),
];

/**
 * Doors that are not reads: a machine joining the cluster as a worker, a
 * backup choosing what is copied and where to. Each also asks
 * `cluster:manage`, so that `data:access` carried by a read-only credential
 * never opens them on its own.
 */
function COPY_OUT_AND_REPOINT_DOORS(): [Controller, string][] {
  return [
    [ClustersController, 'issueJoinToken'],
    [ClustersController, 'registerByosNode'],
    [BackupPoliciesController, 'create'],
    [BackupPoliciesController, 'enableDatabase'],
    [BackupPoliciesController, 'setPlatformConfig'],
    [BackupDestinationsController, 'create'],
    [QuickSetupController, 'start'],
  ];
}

/**
 * The installation's keys: a domain or issuer pointed elsewhere, a provider
 * account, a mail connection, object storage. Not application data, so not
 * behind `data:access`; behind `installation:keys`, held over the whole
 * installation, and `cluster:manage`.
 */
const INSTALLATION_KEY_ROUTES: [Controller, string][] = [
  [ClusterDnsZoneController, 'assignZone'],
  [ClusterDnsZoneController, 'updatePrimaryCertConfig'],
  [ClusterDnsZoneController, 'updateCertConfig'],
  [ClusterDnsZoneController, 'configureIssuer'],
  [ClusterDnsZoneController, 'configureDnsSecret'],
  [ClusterDnsZoneController, 'configureDnsIssuers'],
  [ClusterDnsZoneController, 'configureIssuerByType'],
  [ClusterDnsZoneController, 'removeZone'],
  [ClusterDnsZoneController, 'removeAssignment'],
  [DnsZoneController, 'createZone'],
  [DnsZoneController, 'deleteZone'],
  [ClusterDnsZoneController, 'configureSystemIngress'],
  [ClusterDnsZoneController, 'syncAuthDomain'],
  [ClusterDnsZoneController, 'syncApiDomain'],
  [ClusterDnsZoneController, 'syncWebDomain'],
  [HetznerObjectStorageConnectionController, 'connect'],
  [HetznerObjectStorageConnectionController, 'updateDestinations'],
  [ScalewayObjectStorageConnectionController, 'connect'],
  [ScalewayObjectStorageConnectionController, 'updateDestinations'],
  [DnsKeyController, 'connect'],
  [DnsKeyController, 'remove'],
  [ManagementController, 'configureProvider'],
  [ManagementController, 'rotateProviderCredentials'],
  [ManagementController, 'enableProvider'],
  [MailConnectionsController, 'connect'],
  [MailConnectionsController, 'activate'],
  [MailConnectionsController, 'publishFor'],
  [MailConnectionsController, 'retryWebhook'],
];

const NOT_DOORS: [Controller, string][] = [
  [ScheduledJobsController, 'list'],
  [ScheduledJobsController, 'runs'],
  [ClustersController, 'rebuildPlan'],
  [ClustersController, 'controlRestorePlan'],
  [ServersController, 'getConsoleOutput'],
  [InfrastructureOperationsController, 'downloadLog'],
  [InfrastructureOperationsController, 'readLogChunk'],
  [BackupJobsController, 'create'],
  [BackupPoliciesController, 'pause'],
  [BackupPoliciesController, 'resume'],
  [BackupPoliciesController, 'list'],
  [BackupDestinationsController, 'test'],
  [BackupDestinationsController, 'setCost'],
  [GatewayController, 'status'],
  [ClusterDnsZoneController, 'reconcileAssignment'],
  [ManagementController, 'updateProviderRegions'],
  [ManagementController, 'updateProviderCredentialsExpiry'],
  [HetznerObjectStorageConnectionController, 'status'],
  [ScalewayObjectStorageConnectionController, 'status'],
  [DnsKeyController, 'status'],
  // Leaves out what its steps printed for whoever has no data access, and is recorded when it does not.
  [StackInstanceController, 'get'],
];

/** Builds name no application in their path; `BuildAccessService` resolves it from the build. */
const CHECKED_BY_BUILD_ACCESS: [Controller, string][] = [
  [AppBuildsController, 'getBuild'],
  [AppBuildsController, 'refreshBuild'],
  [StandaloneBuildsController, 'getBuild'],
];

function checkedOn(controller: Controller, method: string): string {
  const handler = (controller.prototype as Record<string, unknown>)[
    method
  ] as object;
  return (
    Reflect.getMetadata(DATA_DOOR_CHECKED_ON_KEY, handler) ??
    Reflect.getMetadata(DATA_DOOR_CHECKED_ON_KEY, controller) ??
    'installation'
  );
}

function pathOf(target: object): string {
  const path: unknown = Reflect.getMetadata(PATH_METADATA, target);
  return Array.isArray(path) ? path.join('/') : String(path ?? '');
}

/** Whether a guard that knows the application stands in front of this route and can find it. */
function checkedPerApplication(
  controller: Controller,
  method: string,
): boolean {
  if (
    CHECKED_BY_BUILD_ACCESS.some(([c, m]) => c === controller && m === method)
  ) {
    return true;
  }
  const handler = (controller.prototype as Record<string, unknown>)[
    method
  ] as object;
  const guards: unknown[] = [
    ...(Reflect.getMetadata(GUARDS_METADATA, controller) ?? []),
    ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []),
  ];
  const path = `${pathOf(controller)}/${pathOf(handler)}`;
  if (guards.includes(AppAccessGuard)) {
    return /:(applicationId|appId|id)\b/.test(path);
  }
  return guards.includes(AppOwnershipGuard) && /:id\b/.test(path);
}

describe('the installation keys', () => {
  it.each(
    INSTALLATION_KEY_ROUTES.map(([c, m]) => [`${c.name}.${m}`, c, m] as const),
  )(
    '%s asks installation:keys and cluster:manage, not data:access',
    (_label, controller, method) => {
      const handler = (controller.prototype as Record<string, unknown>)[
        method
      ] as object;
      expect(Reflect.getMetadata(INSTALLATION_KEYS_KEY, handler)).toBe(true);
      expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toBe(
        IAM_PERMISSION.CLUSTER_MANAGE,
      );
      expect(isDoor(controller, method)).toBe(false);
    },
  );
});

describe('where each data door decides data:access', () => {
  const doors = [
    ...WHOLE_CONTROLLERS.flatMap((c) =>
      routesOf(c).map((m) => [c, m] as [Controller, string]),
    ),
    ...DOOR_ROUTES,
  ];

  it.each(doors.map(([c, m]) => [`${c.name}.${m}`, c, m] as const))(
    '%s',
    (_label, controller, method) => {
      expect(checkedOn(controller, method)).toBe(
        checkedPerApplication(controller, method)
          ? 'application'
          : 'installation',
      );
    },
  );
});

describe('data doors carry @DataDoor', () => {
  it.each(
    WHOLE_CONTROLLERS.flatMap((c) =>
      routesOf(c).map((m) => [`${c.name}.${m}`, c, m] as const),
    ),
  )('%s', (_label, controller, method) => {
    expect(isDoor(controller, method)).toBe(true);
  });

  it.each(DOOR_ROUTES.map(([c, m]) => [`${c.name}.${m}`, c, m] as const))(
    '%s',
    (_label, controller, method) => {
      expect(isDoor(controller, method)).toBe(true);
    },
  );

  it.each(
    COPY_OUT_AND_REPOINT_DOORS().map(
      ([c, m]) => [`${c.name}.${m}`, c, m] as const,
    ),
  )('%s also asks cluster:manage', (_label, controller, method) => {
    const handler = (controller.prototype as Record<string, unknown>)[
      method
    ] as object;
    expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toBe(
      IAM_PERMISSION.CLUSTER_MANAGE,
    );
  });

  it.each(NOT_DOORS.map(([c, m]) => [`${c.name}.${m}`, c, m] as const))(
    '%s is not a door',
    (_label, controller, method) => {
      expect(isDoor(controller, method)).toBe(false);
    },
  );
});

/**
 * A route whose path says it hands out data and that is not marked as a door.
 *
 * Heuristic by design: a name is not proof, which is why an exemption names
 * its reason. A new route matching the pattern turns this red until it is
 * either marked or argued for here.
 */
const DATA_PATH =
  /[/-](logs?|console|connection-info|secrets\/read|dump|download|restore|shell|db\/query|query)\b/;

/** `VERB /path` → why a route matching the pattern is not a data door. */
const EXEMPT: Record<string, string> = {
  'GET /identity/console':
    "The identity provider's administration console, not an application's data: reads whether its path is refused.",
  'POST /identity/console/open':
    "Opens the identity provider's console for a while; gated on iam:manage-users and audited.",
  'POST /identity/console/close':
    "Closes the identity provider's console; gated on iam:manage-users and audited.",
  'GET /observability/clusters/:clusterId/apps/logs/volume':
    'How many lines per level over time, with no search and no line: a platform operator reads it without data access.',
  'GET /observability/applications/:id/logs/volume':
    'How many lines per level over time, with no search and no line: a platform operator reads it without data access.',
  'GET /logs':
    "LogReachService asks for data:access on each application, and for data:access everywhere before Flui's own parts; the lines of a server carry no application data.",
  'GET /logs/overview':
    'How many lines per source over time, counted over what GET /logs would show the same person.',
  'GET /logs/events':
    'Problems and changes by name, as GET /problems tells them; nothing an application wrote is read.',
  'GET /logs/sign-ins':
    "What the SSH of a server wrote; gated on cluster:manage, and it carries no application's data.",
  'GET /observability/clusters/:clusterId/host-logs':
    "The nodes' own sources only (journal, bootstrap, Flui's files on the host); application output never reaches this query.",
  'GET /infrastructure/clusters/control-restore/plan':
    'Lists what a restore of the control cluster would bring back, by name, without any content.',
  'POST /projects/:projectId/stack-instances/:instanceId/data/restore':
    'Puts what a temporary instance had saved of its own back into it; gives no data to whoever asks.',
  'GET /infrastructure/servers/:id/console-output':
    "The server's boot console: the bootstrap prints no secret value, and it carries no application data.",
  'GET /infrastructure/operations/:operationId/log':
    'A node installation log: the bootstrap prints no secret value and the install log service redacts any that slips through.',
  'GET /infrastructure/operations/:operationId/log/chunk':
    'A node installation log: the bootstrap prints no secret value and the install log service redacts any that slips through.',
};

const EXEMPT_DIRS = [
  // Covered by access.controller.authz.spec.ts and terminal-target.resolver.spec.ts.
  join('modules', 'access'),
  join('modules', 'terminal'),
];

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...controllerFiles(full));
    else if (entry.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

function pathsOf(meta: unknown): string[] {
  if (meta === undefined) return [''];
  return (Array.isArray(meta) ? meta : [meta]).map(String);
}

interface LookalikeRoute {
  key: string;
  handler: string;
  door: boolean;
}

function lookalikeRoutes(): LookalikeRoute[] {
  const found: LookalikeRoute[] = [];
  const src = join(__dirname, '..', '..');
  for (const file of controllerFiles(join(src, 'modules'))) {
    if (EXEMPT_DIRS.some((d) => file.includes(`/${d}/`))) continue;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file) as Record<string, unknown>;
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function') continue;
      const controller = exported as Controller;
      const base = Reflect.getMetadata(PATH_METADATA, controller);
      if (base === undefined) continue;
      for (const method of routesOf(controller)) {
        const handler = (controller.prototype as Record<string, unknown>)[
          method
        ] as object;
        const verb = RequestMethod[
          Reflect.getMetadata(METHOD_METADATA, handler) as number
        ] as string;
        for (const b of pathsOf(base)) {
          for (const p of pathsOf(
            Reflect.getMetadata(PATH_METADATA, handler),
          )) {
            const path = `/${b}/${p}`.replace(/\/+/g, '/').replace(/\/$/, '');
            if (!DATA_PATH.test(path)) continue;
            found.push({
              key: `${verb} ${path}`,
              handler: `${controller.name}.${method}`,
              door: isDoor(controller, method),
            });
          }
        }
      }
    }
  }
  return found;
}

describe('routes that look like data doors', () => {
  const routes = lookalikeRoutes();

  it('finds the known doors, so the scan is not silently empty', () => {
    expect(routes.map((r) => r.key)).toEqual(
      expect.arrayContaining([
        'POST /applications/:id/db/query',
        'POST /applications/:id/secrets/read',
        'GET /observability/applications/:id/logs',
      ]),
    );
  });

  it('are all marked or named in the exemption list', () => {
    const unmarked = routes
      .filter((r) => !r.door && !EXEMPT[r.key])
      .map((r) => `${r.key} (${r.handler})`);
    expect(unmarked).toEqual([]);
  });

  it('exempts only routes that exist and are still unmarked', () => {
    const stale = Object.keys(EXEMPT).filter(
      (key) => !routes.some((r) => r.key === key && !r.door),
    );
    expect(stale).toEqual([]);
  });
});
