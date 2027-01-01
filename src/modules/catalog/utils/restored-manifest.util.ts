import type { ApplicationResources } from '../../applications/interfaces/source-config.interface';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import {
  CatalogEnvVar,
  CatalogImageSource,
  CatalogManifest,
  CatalogResources,
  CatalogVolume,
} from '../interfaces/catalog-manifest.interface';

/** What an install made to receive a backup takes of its catalog entry. */
export interface RestoredInstall {
  /** The restore it was made for, so one that is taken up again finds it. A copy of the install has none. */
  job?: string;
  /** The moment it was told to stop at while its data was replayed. */
  until?: string;
  /** Its data is there, so what comes after must neither restore nor remove it. */
  loaded?: boolean;
  /** The one database of a composed application that is installed. */
  component?: string;
  /** The tag the backup was taken from, when the entry has moved to a version that cannot take it. */
  imageTag?: string;
  /** At least this, whatever the entry says. */
  volumeSize?: string;
  /** What its source ran with, which is known to be enough for it. */
  resources?: Pick<ApplicationResources, 'cpu' | 'memory'>;
}

/** What a copy of such an install is: the same part of the entry, with nothing to restore. */
export function asCopied(
  restored: RestoredInstall | null | undefined,
): RestoredInstall | undefined {
  if (!restored) return undefined;
  const { job: _job, loaded: _loaded, until: _until, ...part } = restored;
  return part;
}

/** Read by pgBackRest itself, whatever the image that runs it. */
export const PG_RECOVERY_SETTINGS = 'PGBACKREST_RECOVERY_OPTION';

/** What Flui boots a database with to restore it; no person sets one. */
const isRestoreSwitch = (name: string): boolean =>
  /^FLUI_(PG|MARIADB)_[A-Z0-9_]+$/.test(name) || name === PG_RECOVERY_SETTINGS;

interface Part {
  image: CatalogImageSource;
  volumes?: CatalogVolume[];
  env?: CatalogEnvVar[];
  resources?: CatalogResources;
}

/**
 * The entry as a restore installs it. Everything else of an install reads the
 * manifest, so what it needs, what it is asked and what it creates agree.
 */
export function restoredManifest(
  manifest: CatalogManifest,
  restored: RestoredInstall | null | undefined,
  envOverrides: Record<string, string> = {},
): CatalogManifest {
  if (!restored) return manifest;
  const { spec } = manifest;
  if (spec.type !== CatalogAppType.COMPOSED) {
    return {
      ...manifest,
      spec: { ...spec, ...asRestored(spec, restored, envOverrides) },
    };
  }
  const component = spec.components.find((c) => c.name === restored.component);
  if (!component) {
    throw new Error(
      `${manifest.metadata.name} has no "${restored.component}" any more, so this backup cannot be restored into it`,
    );
  }
  return {
    ...manifest,
    spec: {
      type: spec.type,
      components: [
        {
          ...component,
          ...asRestored(component, restored, envOverrides),
          dependsOn: undefined,
          when: undefined,
        },
      ],
    },
  };
}

function sizedAs(
  entry: CatalogResources | undefined,
  { cpu, memory }: NonNullable<RestoredInstall['resources']>,
): CatalogResources {
  const given = (values: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(values).filter(([, value]) => value));
  return {
    ...entry,
    requests: {
      ...entry?.requests,
      ...given({ cpu: cpu?.request, memory: memory?.request }),
    },
    limits: {
      ...entry?.limits,
      ...given({ cpu: cpu?.limit, memory: memory?.limit }),
    },
  };
}

function asRestored(
  part: Part,
  { imageTag, volumeSize, resources }: RestoredInstall,
  envOverrides: Record<string, string>,
): Part {
  const env = part.env ?? [];
  const declared = new Set(env.map((e) => e.name));
  const switches = Object.keys(envOverrides).filter(
    (name) => isRestoreSwitch(name) && !declared.has(name),
  );
  return {
    image: imageTag ? { ...part.image, tag: imageTag } : part.image,
    volumes: volumeSize
      ? part.volumes?.map((v) => ({ ...v, size: volumeSize }))
      : part.volumes,
    ...(resources ? { resources: sizedAs(part.resources, resources) } : {}),
    env: [
      ...env,
      ...switches.map((name) => ({ name, value: '', secret: true })),
    ],
  };
}
