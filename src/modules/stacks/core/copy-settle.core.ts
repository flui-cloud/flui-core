import { randomUUID } from 'node:crypto';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import type { ApplicationEnvVar } from '../../applications/interfaces/source-config.interface';
import type {
  PoolerMode,
  PoolerSpec,
} from '../../applications/utils/db-pooler.core';
import {
  RegistryImageCopy,
  fluiHostOf,
  fluiImageName,
  fluiImagesOf,
} from '../../flui-registry/registry-image';
import type { CatalogSecretGeneratorService } from '../../catalog/services/catalog-secret-generator.service';
import {
  CopyRemap,
  PlannedComponent,
  PlannedVariable,
  holesIn,
  nameFor,
} from './copy-remap.core';
import { CopyText, Hole, renderText, renderTree } from './copy-text.core';
import type { DrawRule } from './copy-variables.core';
import type { SnapshotAddress, SnapshotJob } from './stack-snapshot.core';
import { stackCopyRefused } from '../stack-errors';

export interface SettleTools {
  secrets: Pick<
    CatalogSecretGeneratorService,
    'generate' | 'rsaPrivateKey' | 'certificate' | 'bcrypt'
  >;
  seal: (value: string) => string;
  /** The value of a variable of the source, opened; asked only for what a person chose to carry over. */
  read: (applicationId: string, variable: string) => string | null;
  newPooler: (mode: PoolerMode) => PoolerSpec;
  newId?: () => string;
}

export interface CopiedComponent {
  sourceApplicationId: string;
  component: PlannedComponent;
  /** The row to create, with its id: names, configuration, and variables with their secrets encrypted. */
  application: ApplicationEntity;
  /**
   * The image to put in the copy's own part of the instance's registry before
   * it starts; null when it is not there or still has to be built.
   */
  imageCopy: RegistryImageCopy | null;
  /** Switched off, whatever they are in the source. */
  jobs: Array<SnapshotJob & { command: string; resourceName: string }>;
  /** What it answered on, in the names of the copy. `host` is null until the copy has its own. */
  addresses: Array<Omit<SnapshotAddress, 'host'> & { host: string | null }>;
  /** For the ones a database block brings up for another component. */
  attachedTo: { applicationId: string; service: string } | null;
}

export interface CopiedInstall {
  sourceInstallId: string;
  id: string;
  slug: string;
  displayName: string;
  componentName: string;
  definitionId: string;
  options: Record<string, boolean>;
  authMode: string | null;
  exposure: string | null;
  applicationIds: string[];
}

export interface CopiedStack {
  /** What others need comes before them. */
  components: CopiedComponent[];
  installs: CopiedInstall[];
}

/** Draws what the copy has of its own and writes every row it is made of. Nothing is saved here. */
export function settleCopy(
  snapshot: { installs: SnapshotInstalls },
  remap: CopyRemap,
  tools: SettleTools,
): CopiedStack {
  const newId = tools.newId ?? randomUUID;
  const ids = new Map(
    remap.components.map((c) => [c.source.applicationId, newId()]),
  );
  const installIds = new Map(remap.installs.map((i) => [i.id, newId()]));
  const values = valuesOf(remap, tools);
  const fill = (hole: Hole): string | null => {
    if (hole.put !== 'variable') return nameFor(remap, hole) ?? null;
    const value = values(hole.app, hole.variable);
    return value !== null && hole.encoded ? encodeURIComponent(value) : value;
  };
  const text = (written: CopyText): string => {
    const out = renderText(written, fill);
    if (out === null) throw new Error('A setting of the copy has no value yet');
    return out;
  };

  const components = inOrder(remap).map((planned): CopiedComponent => {
    const { source } = planned;
    const install = source.install && installIds.get(source.install);
    const moved = ownImage(planned, ids.get(source.applicationId));
    const application = applicationOf(planned, remap, {
      image: moved?.ref ?? planned.version?.image?.ref ?? null,
      registryHost: moved?.host,
      id: ids.get(source.applicationId),
      env: planned.variables
        .filter((v) => v.state !== 'dropped')
        .map((v) => envVar(v, planned, remap, values, tools)),
      configuration: renderTree(source.configuration, text) as Record<
        string,
        any
      >,
      labels: {
        ...(install ? { 'flui.cloud/catalog-install': install } : {}),
        ...(source.attachedTo
          ? {
              'flui.cloud/attached-to': ids.get(
                source.attachedTo.applicationId,
              ),
              'flui.cloud/attached-as': source.attachedTo.service,
            }
          : {}),
      },
      metadata: install ? { catalogInstallId: install } : {},
      pooler: source.pooler
        ? {
            ...tools.newPooler(source.pooler.mode as PoolerMode),
            replicas: source.pooler.replicas,
          }
        : null,
    });
    return {
      sourceApplicationId: source.applicationId,
      component: planned,
      application,
      imageCopy: moved?.copy ?? null,
      jobs: source.jobs.map((job, i) => ({
        ...job,
        enabled: false,
        command: text(job.command),
        resourceName: planned.jobs[i].resourceName,
      })),
      addresses: source.addresses.map((address, i) => ({
        ...address,
        host: planned.addresses[i].host,
        gateway: renderTree(address.gateway, text),
      })),
      attachedTo: source.attachedTo
        ? {
            applicationId: ids.get(source.attachedTo.applicationId),
            service: source.attachedTo.service,
          }
        : null,
    };
  });
  return {
    components,
    installs: remap.installs.map((i) => {
      const from = snapshot.installs.find((s) => s.id === i.id);
      return {
        sourceInstallId: i.id,
        id: installIds.get(i.id),
        slug: i.slug,
        displayName: i.title,
        componentName: remap.destination.kind === 'instance' ? i.name : i.label,
        definitionId: from.definition.id,
        options: from.options,
        authMode: from.authMode,
        exposure: from.exposure,
        applicationIds: from.applicationIds.map((id) => ids.get(id)),
      };
    }),
  };
}

type SnapshotInstalls = Array<{
  id: string;
  definition: { id: string };
  options: Record<string, boolean>;
  authMode: string | null;
  exposure: string | null;
  applicationIds: string[];
}>;

/** Each value is worked out once, so everything that reads it reads the same. */
function valuesOf(
  remap: CopyRemap,
  tools: SettleTools,
): (app: string, variable: string) => string | null {
  const settled = new Map<PlannedVariable, string | null>();
  const value = (app: string, name: string): string | null => {
    const component = remap.components.find(
      (c) => c.source.applicationId === app,
    );
    const v = component?.variables.find((o) => o.name === name);
    if (v?.state !== 'ready') return null;
    if (settled.has(v)) return settled.get(v);
    settled.set(v, null);
    const made = make(component, v);
    settled.set(v, made);
    return made;
  };
  const make = (
    component: PlannedComponent,
    v: PlannedVariable,
  ): string | null => {
    const app = component.source.applicationId;
    if (v.answer?.use === 'value') return v.answer.value;
    if (v.answer?.use === 'source') {
      const read = tools.read(app, v.name);
      if (read) return read;
      throw stackCopyRefused([
        {
          component: component.source.label,
          field: `variable ${v.name}`,
          reason:
            'The original no longer has a value for it. Give it one or leave it out.',
        },
      ]);
    }
    if (v.draws) {
      return draw(
        v.draws,
        (name) => value(app, name),
        () => installSlug(component, remap),
        tools,
      );
    }
    if (v.linked) return value(v.linked.app, v.linked.key);
    return renderText(v.text ?? '', (hole) => {
      if (hole.put !== 'variable') return nameFor(remap, hole) ?? null;
      const read = value(hole.app, hole.variable);
      return read !== null && hole.encoded ? encodeURIComponent(read) : read;
    });
  };
  return value;
}

const installSlug = (component: PlannedComponent, remap: CopyRemap): string =>
  remap.installs.find((i) => i.id === component.source.install)?.slug ??
  component.slug;

function draw(
  rule: DrawRule,
  read: (variable: string) => string | null,
  install: () => string,
  { secrets }: SettleTools,
): string | null {
  switch (rule.draw) {
    case 'random':
      return secrets.generate(rule.length, rule.format ?? null);
    case 'rsa':
      return secrets.rsaPrivateKey(rule.bits, rule.format);
    case 'bcrypt': {
      const of = read(rule.of);
      return of === null ? null : secrets.bcrypt(of);
    }
    default: {
      const key = read(rule.of);
      if (key === null) return null;
      const pem = secrets.certificate(
        key,
        rule.commonName ?? install(),
        rule.days,
      );
      return rule.base64 ? Buffer.from(pem).toString('base64') : pem;
    }
  }
}

function envVar(
  v: PlannedVariable,
  component: PlannedComponent,
  remap: CopyRemap,
  values: (app: string, variable: string) => string | null,
  tools: SettleTools,
): ApplicationEnvVar {
  const base = {
    name: v.name,
    ...(v.source ? { source: v.source } : {}),
    ...(v.secret ? { secret: true } : {}),
  };
  if (v.linked && v.state === 'ready' && !v.answer) {
    const target = remap.components.find(
      (c) => c.source.applicationId === v.linked.app,
    );
    return {
      ...base,
      value: '',
      externalSecretRef: {
        secretName: `${target.slug}${v.linked.after}`,
        key: v.linked.key,
      },
    };
  }
  const value =
    v.state === 'ready' ? values(component.source.applicationId, v.name) : null;
  if (value === null) return { ...base, value: '', pending: true };
  return {
    ...base,
    value: v.secret && value ? tools.seal(value) : value,
    // A later release keeps a drawn value instead of drawing it again.
    ...(v.draws && !component.source.install ? { generated: true } : {}),
  };
}

function applicationOf(
  { source, slug, title, version }: PlannedComponent,
  { destination }: CopyRemap,
  own: {
    id: string;
    image: string | null;
    registryHost?: string;
    env: ApplicationEnvVar[];
    configuration: Record<string, any>;
    labels: Record<string, string>;
    metadata: Record<string, string>;
    pooler: PoolerSpec | null;
  },
): ApplicationEntity {
  const { configuration, image } = own;
  const built = configuration.sourceType === ApplicationSourceType.GIT_BUILD;
  const elsewhere = destination.clusterId !== source.clusterId;
  return {
    ...configuration,
    id: own.id,
    name: title,
    slug,
    clusterId: destination.clusterId,
    k8sNamespace: destination.namespace,
    projectId: destination.projectId,
    componentName: destination.kind === 'instance' ? source.name : source.label,
    status: ApplicationStatus.PENDING,
    // A stopped original counts none, and a copy that never starts is never ready.
    replicas: configuration.replicas || 1,
    sourceConfig: built
      ? { ...configuration.sourceConfig, ...revisionOf(version) }
      : { ...configuration.sourceConfig, imageRef: image },
    imageRef: image,
    imageRegistryHost: own.registryHost ?? source.image.registryHost,
    env: own.env,
    volumes: elsewhere
      ? configuration.volumes.map(({ storageClass: _, ...rest }) => rest)
      : configuration.volumes,
    labels: { ...configuration.labels, ...own.labels },
    metadata: {
      ...configuration.metadata,
      ...own.metadata,
    },
    pooler: own.pooler,
    databaseHa: null,
    deployOnPush: false,
    autoDeploy: false,
    dedicatedNodeName: null,
    tags: [],
  } as unknown as ApplicationEntity;
}

/**
 * An image on the instance's own registry is only for the application it
 * belongs to, and goes away with it: the copy gets one of its own.
 */
export function ownImage(
  { source, version }: Pick<PlannedComponent, 'source' | 'version'>,
  id: string,
): { host: string; ref: string; copy: RegistryImageCopy } | null {
  const image = version?.image;
  const host = fluiHostOf(image?.ref, source.applicationId);
  if (!host) return null;
  const from = fluiImagesOf(image.ref, host, source.applicationId);
  const { digest } = image;
  const [, tag = null] =
    /:([\w.-]{1,128})$/.exec(
      image.ref.split('@')[0].slice(fluiImageName(host, from).length),
    ) ?? [];
  return {
    host,
    ref: `${fluiImageName(host, id)}${tag ? `:${tag}` : ''}@${digest}`,
    copy: { from, to: id, digest, tag },
  };
}

/** Where a component built from a repository is built from next. */
export function revisionOf(
  version: PlannedComponent['version'],
): Record<string, string> {
  if (version?.from === 'branch') return { branch: version.ref };
  return version?.from === 'commit' ? { commitSha: version.ref } : {};
}

/** Databases before what reads them. Two that name each other keep the order they had. */
export function inOrder<T extends Pick<PlannedComponent, 'source'>>({
  components,
}: {
  components: T[];
}): T[] {
  const out: T[] = [];
  const seen = new Set<T>();
  const visit = (component: T) => {
    if (seen.has(component)) return;
    seen.add(component);
    for (const id of needsOf(component)) {
      const other = components.find((c) => c.source.applicationId === id);
      if (other) visit(other);
    }
    out.push(component);
  };
  for (const component of components) visit(component);
  return out;
}

export function needsOf({
  source,
}: Pick<PlannedComponent, 'source'>): string[] {
  return [
    ...source.variables.flatMap((v) => (v.linked ? [v.linked.app] : [])),
    ...holesIn(source).flatMap((h) =>
      h.put === 'slug' || h.put === 'variable' ? [h.app] : [],
    ),
  ].filter((app) => app !== source.applicationId);
}
