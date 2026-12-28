import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import { restoredManifest } from '../../catalog/utils/restored-manifest.util';
import { configurationOf } from '../../applications/services/revision-configuration.core';
import {
  DEPLOY_OVERRIDES_METADATA_KEY,
  readStoredOverrides,
} from '../../applications/utils/deploy-overrides.util';
import {
  ENDPOINT_SPEC_METADATA_KEY,
  wantsNoAddress,
} from '../../applications/utils/endpoint-spec.util';
import { isPlatformLabel } from '../../applications/utils/platform-keys.util';
import type { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import type { CatalogManifest } from '../../catalog/interfaces/catalog-manifest.interface';
import { hasLiteralSecret } from './copy-secrets.core';

export const manifestOf = (install: CatalogInstallEntity) =>
  install.definition
    ? restoredManifest(install.definition.manifest, install.restored)
    : undefined;

export function withoutLogin(url: string | undefined): string | undefined {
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

const KEPT_METADATA = new Set([
  'catalogDefinitionId',
  'catalogVersion',
  'composedComponent',
  'entrypointPath',
]);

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

export function configurationFor(
  app: ApplicationEntity,
): Record<string, unknown> {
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
      ...pick(app.metadata, (key) => KEPT_METADATA.has(key)),
      ...exposureChosen(app),
      ...noAddress(app),
    },
    allowMasterPlacement: !!app.allowMasterPlacement,
  };
}

export function withoutWrittenSecrets(
  manifest: CatalogManifest,
): CatalogManifest {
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
