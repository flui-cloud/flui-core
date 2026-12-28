import { createHash } from 'node:crypto';
import type { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { asCopied } from '../../catalog/utils/restored-manifest.util';
import { digestIn, sameTag } from '../../applications/utils/image-digest.util';
import type { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import type { CatalogEnvVar } from '../../catalog/interfaces/catalog-manifest.interface';
import {
  type CopyRefusal,
  type SnapshotJob,
  type SnapshotComponent,
  type StackSnapshot,
  type SnapshotRows,
} from './snapshot-shape.core';
import {
  configurationFor,
  manifestOf,
  withoutLogin,
  withoutWrittenSecrets,
} from './snapshot-configuration.core';
import { namesOfRows } from './snapshot-names.core';
import { MOVE_IT, withoutLeaks } from './snapshot-leaks.core';
import {
  CopyText,
  compileText,
  compileTree,
  textsIn,
  wordsOf,
} from './copy-text.core';
import {
  OpenVariable,
  VariableOwner,
  copyVariables,
} from './copy-variables.core';
import { writesOutside } from './copy-outside.core';
import { hasLiteralSecret } from './copy-secrets.core';
import { partOf } from './stack-instance-names.core';

export type {
  CopyRefusal,
  SnapshotAddress,
  SnapshotComponent,
  SnapshotInstall,
  SnapshotJob,
  SnapshotRows,
  SnapshotShared,
  StackSnapshot,
} from './snapshot-shape.core';
export { hostOf, namesOfRows } from './snapshot-names.core';

/** Where the settings of a public address are said to be. */
export const GATEWAY = 'address settings';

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
