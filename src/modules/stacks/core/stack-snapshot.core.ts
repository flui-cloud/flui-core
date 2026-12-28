import { createHash } from 'node:crypto';
import type { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import type { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import type { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import { installIdOf } from '../../applications/services/application-grouping.core';
import {
  RestoredInstall,
  asCopied,
  restoredManifest,
} from '../../catalog/utils/restored-manifest.util';
import { configurationOf } from '../../applications/services/revision-configuration.core';
import {
  DEPLOY_OVERRIDES_METADATA_KEY,
  readStoredOverrides,
} from '../../applications/utils/deploy-overrides.util';
import {
  ContainerImage,
  digestIn,
  sameTag,
} from '../../applications/utils/image-digest.util';
import {
  ENDPOINT_SPEC_METADATA_KEY,
  wantsNoAddress,
} from '../../applications/utils/endpoint-spec.util';
import { isPlatformLabel } from '../../applications/utils/platform-keys.util';
import type { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import type { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import type {
  CatalogEnvVar,
  CatalogManifest,
} from '../../catalog/interfaces/catalog-manifest.interface';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type {
  SharedDependencyOnCopy,
  StackEntity,
} from '../entities/stack.entity';
import { objectNames } from './copy-objects.core';
import {
  CopyText,
  CopyTree,
  KnownSecret,
  compileText,
  compileTree,
  isStrong,
  textsIn,
  wordsOf,
} from './copy-text.core';
import {
  CopyVariable,
  OpenVariable,
  VariableOwner,
  copyVariables,
} from './copy-variables.core';
import { writesOutside } from './copy-outside.core';
import { hasLiteralSecret } from './copy-secrets.core';
import { NamedApp, SourceNames } from './source-names.core';
import { partOf } from './stack-instance-names.core';

/** One thing that cannot be copied, in words for whoever asked. Never a value. */
export interface CopyRefusal {
  component: string;
  /** Where it is: `variable DATABASE_URL`, `start command`. Null: the component itself. */
  field: string | null;
  reason: string;
}

/** Where the settings of a public address are said to be. */
export const GATEWAY = 'address settings';

export interface SnapshotJob {
  name: string;
  schedule: string;
  command: CopyText;
  timezone: string | null;
  concurrencyPolicy: string;
  enabled: boolean;
  origin: string;
}

export interface SnapshotAddress {
  host: string;
  path: string;
  type: string;
  certChallenge: string;
  hostnameMode: string;
  port: number;
  gateway: CopyTree;
}

/** One application of the stack; a composed install has one for each part. */
export interface SnapshotComponent {
  applicationId: string;
  /** Its name in every copy; the copy's slug is made of it. */
  name: string;
  /** What the stack calls it. */
  label: string;
  /** Its display name. */
  title: string;
  slug: string;
  namespace: string;
  clusterId: string;
  install: string | null;
  part: string | null;
  attachedTo: { applicationId: string; service: string } | null;
  image: {
    ref: string | null;
    /** Null: not known, so it cannot be run again as it is. */
    digest: string | null;
    containers: ContainerImage[];
    buildId: string | null;
    commitSha: string | null;
    registryHost: string | null;
  };
  /** `RevisionConfiguration`, without its variables and what only fits the source. */
  configuration: CopyTree;
  variables: CopyVariable[];
  jobs: SnapshotJob[];
  addresses: SnapshotAddress[];
  /** Commands and files that hold an address outside the stack, as `settingAt` calls them. */
  outside: string[];
  pooler: { mode: string; replicas: number } | null;
  /** True when the source keeps several copies of this database in step. */
  highlyAvailable: boolean;
  /** True when it scaled on a queue, which only the source is connected to. */
  scaledOnQueue: boolean;
}

export interface SnapshotInstall {
  id: string;
  name: string;
  label: string;
  title: string;
  slug: string;
  definition: {
    id: string;
    slug: string;
    version: string;
    /** Of a database restored alone, only its part. What somebody wrote in it as a secret is left out. */
    manifest: CopyTree;
  };
  /** What it takes of the definition, when it was made to receive a backup. */
  restored?: RestoredInstall;
  options: Record<string, boolean>;
  authMode: string | null;
  exposure: string | null;
  /** Names of what was asked when it was installed; the answers are variables. */
  inputs: string[];
  applicationIds: string[];
}

export interface SnapshotShared {
  name: string;
  onCopy: SharedDependencyOnCopy;
  address: string | null;
  application: {
    id: string;
    name: string;
    slug: string;
    namespace: string;
    clusterId: string;
    /** Its own first; none when it serves none. */
    ports: number[];
    /** True for one that goes away by itself. */
    temporary: boolean;
  } | null;
}

const manifestOf = (install: CatalogInstallEntity) =>
  install.definition
    ? restoredManifest(install.definition.manifest, install.restored)
    : undefined;

/** All it takes to make a stack again somewhere else, without one of its secrets. */
export interface StackSnapshot {
  version: 1;
  takenAt: string;
  source: {
    stackId: string;
    name: string;
    slug: string;
    projectId: string;
    clusterId: string;
    instanceId: string | null;
  };
  components: SnapshotComponent[];
  installs: SnapshotInstall[];
  shared: SnapshotShared[];
  refused: CopyRefusal[];
  /** Every way the source can be named, what cannot be copied included. */
  names: SourceNames;
  /** The same for two snapshots of the same thing. */
  fingerprint: string;
}

export interface SnapshotRows {
  stack: StackEntity;
  instance: StackInstanceEntity | null;
  apps: ApplicationEntity[];
  /** With their definition. */
  installs: CatalogInstallEntity[];
  attached: ApplicationServiceEntity[];
  /** The current revision of each application. */
  revisions: AppRevisionEntity[];
  jobs: ScheduledJobEntity[];
  endpoints: AppEndpointEntity[];
  sharedApps: ApplicationEntity[];
}

const MOVING = new Set([
  ApplicationStatus.PROVISIONING,
  ApplicationStatus.UPDATING,
  ApplicationStatus.ROLLING_BACK,
  ApplicationStatus.WAITING_FOR_ROOM,
]);

/** Components caught between two versions: what is recorded of them is half of each. */
export function movingIn({ apps }: SnapshotRows): string[] {
  return apps
    .filter((app) => MOVING.has(app.status))
    .map((app) => app.componentName ?? app.name);
}

/** What ran last by its content; null when a release that failed left another image recorded. */
function digestFor(
  app: ApplicationEntity,
  revision: AppRevisionEntity,
): string | null {
  const settled =
    !app.imageRef ||
    !revision.imageRef ||
    sameTag(revision.imageRef, app.imageRef);
  if (!settled) return null;
  return digestIn(app.imageRef) ?? revision.imageDigest ?? null;
}

const MOVE_IT =
  'It has a password or key written in it, which a copy must not take. Put it in a variable marked as secret.';

function whyNot(
  app: ApplicationEntity,
  install: CatalogInstallEntity | undefined,
  released: boolean,
): string | null {
  if (app.category === ApplicationCategory.SYSTEM) {
    return 'It is part of Flui itself.';
  }
  if (app.status === ApplicationStatus.DELETING) return 'It is being removed.';
  if (app.sourceType === ApplicationSourceType.HELM_CHART) {
    return 'It was installed from a chart, and Flui cannot change the names written inside it.';
  }
  if (app.sourceType === ApplicationSourceType.RAW_MANIFEST) {
    return 'It was installed from YAML files, and Flui cannot change the names written inside them.';
  }
  if (install && install.status !== CatalogInstallStatus.RUNNING) {
    return 'Its installation from the catalog is not complete.';
  }
  return released ? null : 'It has never been released.';
}

const envOf = (
  install: CatalogInstallEntity | undefined,
  part: string | null,
): CatalogEnvVar[] => {
  const spec = install?.definition?.manifest?.spec as {
    env?: CatalogEnvVar[];
    components?: Array<{ name: string; env?: CatalogEnvVar[] }>;
  };
  return spec?.components?.find((c) => c.name === part)?.env ?? spec?.env ?? [];
};

const partName = (app: ApplicationEntity): string | null =>
  app.metadata?.composedComponent ??
  app.labels?.['flui.cloud/composed-component'] ??
  null;

function withoutLogin(url: string | undefined): string | undefined {
  return url?.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
}

function sourceOf(app: ApplicationEntity): Record<string, unknown> {
  const source = app.sourceConfig;
  if (source?.type !== 'git_build') {
    const { type, pullPolicy } = source as {
      type: string;
      pullPolicy?: string;
    };
    return { type, ...(pullPolicy ? { pullPolicy } : {}) };
  }
  const kept: Partial<GitBuildSourceConfig> = {
    type: source.type,
    repositoryId: source.repositoryId,
    branch: source.branch,
    gitUrl: withoutLogin(source.gitUrl),
    commitSha: source.commitSha,
    framework: source.framework,
    buildMode: source.buildMode,
    dockerfile: source.dockerfile,
    subPath: source.subPath,
  };
  return Object.fromEntries(
    Object.entries(kept).filter(([, value]) => value !== undefined),
  );
}

const KEPT_METADATA = [
  'catalogDefinitionId',
  'catalogVersion',
  'composedComponent',
  'entrypointPath',
];
/** Labels that say whose it is; the copy gets its own. */
const TIES = new Set([
  'flui.cloud/catalog-install',
  'flui.cloud/attached-to',
  'flui.cloud/attached-as',
]);

const pick = (
  values: Record<string, string> | null | undefined,
  keep: (key: string) => boolean,
): Record<string, string> =>
  Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => keep(key)));

/** Chosen over what the manifest says. Without it the next release could make a private copy public. */
function exposureChosen(app: ApplicationEntity): Record<string, string> {
  const exposure = readStoredOverrides(app.metadata)?.exposure;
  return exposure
    ? { [DEPLOY_OVERRIDES_METADATA_KEY]: JSON.stringify({ exposure }) }
    : {};
}

/** Only that it has no address of its own accord: the name of one is the original's. */
const noAddress = (app: ApplicationEntity): Record<string, string> =>
  wantsNoAddress(app.metadata)
    ? { [ENDPOINT_SPEC_METADATA_KEY]: JSON.stringify({ auto: false }) }
    : {};

function configurationFor(app: ApplicationEntity): Record<string, unknown> {
  const { env, pooler, databaseHa, ...rest } = configurationOf(app);
  const scaling = app.scaling ? { ...app.scaling } : null;
  if (scaling) delete scaling.queue;
  return {
    ...rest,
    sourceConfig: sourceOf(app),
    scaling: app.scaling?.queue ? { ...scaling, enabled: false } : scaling,
    volumes: (app.volumes ?? []).map(
      ({ name, mountPath, size, storageClass }) => ({
        name,
        mountPath,
        ...(size ? { size } : {}),
        ...(storageClass ? { storageClass } : {}),
      }),
    ),
    labels: pick(
      app.labels,
      (key) =>
        !TIES.has(key) &&
        (!isPlatformLabel(key) || key.startsWith('flui.cloud/')),
    ),
    metadata: {
      ...pick(app.metadata, (key) => KEPT_METADATA.includes(key)),
      ...exposureChosen(app),
      ...noAddress(app),
    },
    allowMasterPlacement: !!app.allowMasterPlacement,
  };
}

/** Settings that make a component connect somewhere. */
const CONNECTING = new Set([
  'configFiles',
  'startCommand',
  'command',
  'companions',
  'healthProbe',
]);

/** Where a scheduled job is said to be. */
export const jobSetting = (name: string) => `scheduled job ${name}`;

/** Where a setting is, in the words of the application's page. */
export function settingAt(
  path: string[],
  source: Pick<SnapshotComponent, 'configuration'>,
): string {
  const [field, index] = path;
  const configuration = source.configuration as Record<string, any>;
  switch (field) {
    case 'configFiles':
      return `configuration file ${configuration.configFiles[index].path}`;
    case 'startCommand':
    case 'command':
      return 'start command';
    case 'healthProbe':
      return 'health check';
    case 'companions':
      return 'helper container';
    case 'labels':
      return `label ${index}`;
    case 'sourceConfig':
      return 'source settings';
    default:
      return field;
  }
}

function withoutWrittenSecrets(manifest: CatalogManifest): CatalogManifest {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value === 'string') return hasLiteralSecret(value) ? '' : value;
    if (value === null || typeof value !== 'object') return value;
    const entry = value as Record<string, unknown>;
    const holds =
      typeof entry.value === 'string' &&
      entry.secret === true &&
      !entry.value.includes('{{');
    const asked = entry.sensitive === true && 'default' in entry;
    return Object.fromEntries(
      Object.entries(entry)
        .filter(
          ([key]) =>
            !(holds && key === 'value') && !(asked && key === 'default'),
        )
        .map(([key, v]) => [key, visit(v)]),
    );
  };
  return visit(manifest) as CatalogManifest;
}

/** The host of an address written with or without its scheme; null when it cannot be read. */
export function hostOf(address: string): string | null {
  const written = address.trim();
  try {
    const url = new URL(
      written.includes('://') ? written : `http://${written}`,
    );
    return url.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** The names by which the source and what it shares can be written somewhere. */
export function namesOfRows(
  rows: SnapshotRows,
  labelOf: (app: ApplicationEntity) => string,
): SourceNames {
  const named = (app: ApplicationEntity): NamedApp => ({
    id: app.id,
    label: labelOf(app),
    name: app.name,
    slug: app.slug,
    namespace: app.k8sNamespace,
    objects: objectNames(
      { ...app, pooled: !!app.pooler },
      rows.jobs
        .filter((j) => j.applicationId === app.id)
        .map((j) => j.resourceName),
    ).map((o) => o.name),
  });
  const hosts = new Map<string, SourceNames['hosts'][number]>();
  const addHost = (host: string | null | undefined, app: ApplicationEntity) => {
    const lower = host?.toLowerCase();
    if (lower && !hosts.has(lower)) {
      hosts.set(lower, { host: lower, app: app.id, label: labelOf(app) });
    }
  };
  for (const app of rows.apps) {
    const own = rows.endpoints.filter((e) => e.applicationId === app.id);
    for (const e of own) {
      addHost(e.fqdn, app);
      addHost(e.syncedDomain, app);
    }
  }
  for (const install of rows.installs) {
    const app = rows.apps.find((a) => installIdOf(a) === install.id);
    if (!app) continue;
    addHost(install.resolvedFqdn, app);
    addHost(install.requestedDomain, app);
  }
  return {
    apps: rows.apps.map(named),
    installs: rows.installs.map((i) => ({
      id: i.id,
      label: i.componentName ?? i.displayName,
      slug: i.slug,
    })),
    hosts: [...hosts.values()],
    shared: rows.stack.sharedDependencies.flatMap((d) => {
      const app = rows.sharedApps.find((a) => a.id === d.applicationId);
      return app
        ? [{ ...named(app), label: d.name, objects: [], dependency: d.name }]
        : [];
    }),
    sharedHosts: rows.stack.sharedDependencies.flatMap((d) => {
      const host = d.address && hostOf(d.address);
      return host ? [{ host, dependency: d.name }] : [];
    }),
  };
}

/**
 * `open` turns an encrypted value into what it holds, or null. What it returns
 * is matched here and goes no further than this call.
 */
export function photograph(
  rows: SnapshotRows,
  open: (sealed: string) => string | null,
  now = new Date(),
): StackSnapshot {
  const { stack, instance, apps, installs } = rows;
  const attachedOf = (app: ApplicationEntity) =>
    rows.attached.find((s) => s.bbApplicationId === app.id);
  const label = (app: ApplicationEntity) => app.componentName ?? app.name;
  const nameFor = (app: ApplicationEntity): string => {
    const service = instance ? undefined : attachedOf(app);
    const owner = service && apps.find((a) => a.id === service.applicationId);
    return owner
      ? partOf(
          { stackInstanceId: '', componentName: label(owner) },
          service.name,
        ).componentName
      : label(app);
  };
  const installOf = (app: ApplicationEntity) =>
    installs.find((i) => i.id === installIdOf(app));
  const revisionOf = (app: ApplicationEntity) =>
    rows.revisions.find((r) => r.applicationId === app.id);

  const refused: CopyRefusal[] = [];
  const usable = apps.filter((app) => {
    const reason = whyNot(app, installOf(app), !!revisionOf(app));
    if (reason) {
      refused.push({ component: label(app), field: null, reason });
    }
    return !reason;
  });

  const names = namesOfRows(rows, label);
  const owners = usable.map((app): VariableOwner => {
    const install = installOf(app);
    const declared = envOf(install, partName(app));
    return {
      id: app.id,
      install: install?.id,
      part: partName(app) ?? undefined,
      publicDefinition: !!install && !install.definition?.ownerUserId,
      variables: (app.env ?? []).map(
        (v): OpenVariable => ({
          name: v.name,
          secret: !!v.secret || !!v.externalSecretRef,
          source: v.source,
          pending: v.pending,
          generated: v.generated,
          externalSecretRef: v.externalSecretRef,
          declared: declared.find((d) => d.name === v.name),
          value: valueOf(v, open),
        }),
      ),
    };
  });
  const { variables, secrets } = copyVariables(owners, names);
  const compile = (text: string) => compileText(text, names, secrets);
  const published = new Map(
    installs
      .filter((i) => !i.definition?.ownerUserId)
      .map((i) => [
        i.id,
        textsIn(i.definition?.manifest).flatMap(({ text }) => wordsOf(text)),
      ]),
  );

  const components = usable.map((app): SnapshotComponent => {
    const revision = revisionOf(app);
    const service = attachedOf(app);
    const plain = configurationFor(app);
    const configuration = compileTree(plain, compile);
    const known = published.get(installOf(app)?.id ?? '') ?? [];
    const everybodys = (text: CopyText) =>
      wordsOf(text).every((w) => known.some((k) => k.includes(w)));
    const check = (field: string, text: CopyText) => {
      if (!hasLiteralSecret(text) || everybodys(text)) return;
      refused.push({ component: label(app), field, reason: MOVE_IT });
    };
    const outside = new Set<string>();
    const lookOutside = (field: string, text: CopyText) => {
      if (writesOutside(text) && !everybodys(text)) outside.add(field);
    };
    for (const { path, text } of textsIn(configuration)) {
      const field = settingAt(path, { configuration });
      check(field, text);
      if (CONNECTING.has(path[0]) && path.at(-1) !== 'image') {
        lookOutside(field, text);
      }
    }
    const jobs = rows.jobs
      .filter((j) => j.applicationId === app.id)
      .map(
        (j): SnapshotJob => ({
          name: j.name,
          schedule: j.schedule,
          command: compile(j.command),
          timezone: j.timezone ?? null,
          concurrencyPolicy: j.concurrencyPolicy,
          enabled: j.enabled,
          origin: j.origin,
        }),
      );
    for (const job of jobs) {
      check(jobSetting(job.name), job.command);
      lookOutside(jobSetting(job.name), job.command);
    }
    const addresses = rows.endpoints
      .filter((e) => e.applicationId === app.id)
      .map((e) => ({
        host: e.fqdn,
        path: e.routePath ?? '/',
        type: e.endpointType,
        certChallenge: e.certChallenge,
        hostnameMode: e.hostnameMode,
        port: e.k8sServicePort,
        gateway: compileTree(e.gatewayConfig ?? null, compile),
      }));
    for (const { gateway } of addresses) {
      for (const { text } of textsIn(gateway)) check(GATEWAY, text);
    }
    return {
      applicationId: app.id,
      name: nameFor(app),
      label: label(app),
      title: app.name,
      slug: app.slug,
      namespace: app.k8sNamespace,
      clusterId: app.clusterId,
      install: installOf(app)?.id ?? null,
      part: partName(app),
      attachedTo: service
        ? { applicationId: service.applicationId, service: service.name }
        : null,
      image: {
        ref: app.imageRef ?? revision.imageRef ?? null,
        digest: digestFor(app, revision),
        containers: revision.containerImages ?? [],
        buildId: revision.buildId ?? app.desiredBuildId ?? null,
        commitSha: revision.commitSha ?? null,
        registryHost: app.imageRegistryHost ?? null,
      },
      configuration,
      variables: variables.get(app.id),
      jobs,
      addresses,
      outside: [...outside],
      pooler: app.pooler?.enabled
        ? { mode: app.pooler.mode, replicas: app.pooler.replicas }
        : null,
      highlyAvailable: !!app.databaseHa,
      scaledOnQueue: !!app.scaling?.queue,
    };
  });

  const body: Omit<StackSnapshot, 'fingerprint' | 'takenAt'> = {
    version: 1,
    source: {
      stackId: stack.id,
      name: stack.name,
      slug: stack.slug,
      projectId: stack.projectId,
      clusterId: instance?.clusterId ?? stack.clusterId,
      instanceId: instance?.id ?? null,
    },
    components,
    installs: installs.map((i) => ({
      id: i.id,
      name: installName(i, components),
      label: i.componentName ?? i.displayName,
      title: i.displayName,
      slug: i.slug,
      definition: {
        id: i.catalogAppDefinitionId,
        slug: i.definition?.slug,
        version: i.definition?.version,
        manifest: i.definition?.ownerUserId
          ? withoutWrittenSecrets(manifestOf(i))
          : manifestOf(i),
      },
      ...(i.restored ? { restored: asCopied(i.restored) } : {}),
      options: i.options ?? {},
      authMode: i.authMode ?? null,
      exposure: i.requestedExposure ?? null,
      inputs: Object.keys(i.userInputs ?? {}),
      applicationIds: components
        .filter((c) => c.install === i.id)
        .map((c) => c.applicationId),
    })),
    shared: stack.sharedDependencies.map((d) => {
      const app = rows.sharedApps.find((a) => a.id === d.applicationId);
      return {
        name: d.name,
        onCopy: d.onCopy,
        address: d.address ? withoutLogin(d.address) : null,
        application: app
          ? {
              id: app.id,
              name: app.name,
              slug: app.slug,
              namespace: app.k8sNamespace,
              clusterId: app.clusterId,
              ports: portsOf(app),
              temporary: !!app.stackInstanceId,
            }
          : null,
      };
    }),
    refused,
    names,
  };
  return withoutLeaks(
    { ...body, takenAt: now.toISOString(), fingerprint: digestOf(body) },
    secrets,
  );
}

/** A snapshot read back from where it was kept. */
export function snapshotFrom(json: string): StackSnapshot {
  const snapshot = JSON.parse(json);
  if (snapshot.version !== 1) {
    throw new Error(`Unknown snapshot version ${snapshot.version}`);
  }
  return snapshot;
}

export function portsOf(
  app: Pick<ApplicationEntity, 'port' | 'extraPorts'>,
): number[] {
  return [app.port, ...(app.extraPorts ?? []).map((p) => p.port)].filter(
    (port): port is number => !!port,
  );
}

function valueOf(
  v: ApplicationEntity['env'][number],
  open: (sealed: string) => string | null,
): string | null {
  if (v.pending || v.externalSecretRef) return '';
  return v.secret && v.value ? open(v.value) : (v.value ?? '');
}

/** An install on its own is called what its only application is. */
function installName(
  install: CatalogInstallEntity,
  components: SnapshotComponent[],
): string {
  const own = components.filter((c) => c.install === install.id);
  if (own.length === 1 && !own[0].part) return own[0].name;
  return install.componentName ?? install.displayName;
}

const digestOf = (body: object): string =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** The last look: a secret Flui knows, still readable anywhere, is a component less and not a secret more. */
function withoutLeaks(
  snapshot: StackSnapshot,
  secrets: KnownSecret[],
): StackSnapshot {
  const values = secrets.map((s) => s.value).filter(isStrong);
  const holds = (part: unknown) => {
    const written = JSON.stringify(part);
    return values.some((v) => written.includes(JSON.stringify(v).slice(1, -1)));
  };
  const leaking = snapshot.components.filter(holds);
  const installs = snapshot.installs.map((i) =>
    holds(i.definition.manifest)
      ? {
          ...i,
          definition: {
            ...i.definition,
            manifest: withoutValues(i.definition.manifest, values),
          },
        }
      : i,
  );
  return {
    ...snapshot,
    installs,
    components: snapshot.components.filter((c) => !leaking.includes(c)),
    refused: [
      ...snapshot.refused,
      ...leaking.map((c) => ({
        component: c.label,
        field: null,
        reason: MOVE_IT,
      })),
    ],
  };
}

function withoutValues(tree: CopyTree, values: string[]): CopyTree {
  return compileTree(tree, (text) =>
    values.some((v) => text.includes(v)) ? '' : text,
  );
}
