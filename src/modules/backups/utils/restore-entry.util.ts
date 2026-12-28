import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogAppType } from '../../catalog/enums/catalog-app-type.enum';
import type {
  CatalogEnvVar,
  CatalogImageSource,
  CatalogManifest,
  CatalogVolume,
} from '../../catalog/interfaces/catalog-manifest.interface';
import { buildImageRef } from '../../catalog/utils/image-ref.util';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import { contentsOf } from './backup-contents.util';

/**
 * Where a database came from, written on its backup: a restore puts it back
 * into the same entry of the catalog, also once the database is gone.
 */
export interface BackupSource {
  catalogApp?: string;
  /** Its name inside a composed application. */
  component?: string;
  image?: string;
  volumeSize?: string;
  projectId?: string;
}

type SourceRow = Pick<
  ApplicationEntity,
  'labels' | 'imageRef' | 'volumes' | 'projectId'
>;

export function backupSourceOf(app: SourceRow): BackupSource {
  const catalogApp = app.labels?.['flui.cloud/catalog-app'];
  const component = app.labels?.['flui.cloud/composed-component'];
  const volumeSize = biggest((app.volumes ?? []).map((v) => v.size));
  return {
    ...(catalogApp ? { catalogApp } : {}),
    ...(catalogApp && component ? { component } : {}),
    ...(app.imageRef ? { image: app.imageRef } : {}),
    ...(volumeSize ? { volumeSize } : {}),
    ...(app.projectId ? { projectId: app.projectId } : {}),
  };
}

/** What the backup says of itself; what the database says today fills in for one taken before it was written. */
export function sourceOf(
  summary: Record<string, unknown> | null | undefined,
  app: SourceRow | null,
): BackupSource {
  return {
    ...(app ? backupSourceOf(app) : {}),
    ...(summary?.source as BackupSource | undefined),
  };
}

export interface EntryPart {
  image: CatalogImageSource;
  env: CatalogEnvVar[];
  volumes?: CatalogVolume[];
}

/** The database an entry installs, alone or as one part of an application. */
export function databaseIn(
  manifest: CatalogManifest,
  component?: string,
): EntryPart | null {
  const { spec } = manifest;
  if (spec.type !== CatalogAppType.COMPOSED) return component ? null : spec;
  return spec.components.find((c) => c.name === component && c.engine) ?? null;
}

/** Its variables whose value holds something of the install, so that no other one has the same. */
export const namedByInstall = (part: EntryPart | null): string[] =>
  (part?.env ?? [])
    .filter((e) => /\{\{/.test(e.value ?? ''))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

export const imageOf = (part: EntryPart): string => buildImageRef(part.image);

const nameOf = (ref?: string): string | undefined =>
  ref?.split('@')[0].split('/').pop()?.split(':')[0];

/** An image of Docker Hub is written in three ways. */
const inFull = (ref: string): string => {
  const short = ref.replace(/^(index\.)?docker\.io\//, '');
  return short.includes('/') ? short : `library/${short}`;
};

/** The tag of the source, digest included, when it is a tag of the same image. */
export function sameImageTag(
  part: EntryPart,
  image?: string,
): string | undefined {
  const repository = part.image.repository;
  if (!image || !repository) return undefined;
  const full = inFull(image);
  const at = full.indexOf(`${inFull(repository)}:`);
  if (at < 0 || (at > 0 && full[at - 1] !== '/')) return undefined;
  return full.slice(at + inFull(repository).length + 1);
}

/** An image that needs an entry of its own whoever installed it. */
export const entryOfImage = (image?: string): string | undefined =>
  nameOf(image) === 'pgvector' ? 'pgvector' : undefined;

/** Its tables belong to an extension that keeps their list, which a dump does not bring back. */
export const isBehindFerretDb = (image?: string): boolean =>
  nameOf(image) === 'postgres-documentdb';

const GIB = 1024 ** 3;
/** Beside the data: the log of the changes a load writes, of which a server keeps about this much. */
const LOG_BYTES = GIB;

/** Room for the data as it was counted, and never less than the source had. */
export function volumeFor(
  part: EntryPart,
  source: BackupSource,
  summary: Record<string, unknown> | null | undefined,
): string | undefined {
  const bytes = contentsOf(summary)?.bytes;
  const needed = bytes ? bytes * 1.2 + LOG_BYTES : 0;
  const own = part.volumes?.[0]?.size;
  const size = biggest([own, source.volumeSize]);
  if (needed > parseStorageQuantityToBytes(size)) {
    return `${Math.ceil(needed / GIB)}Gi`;
  }
  return size === own ? undefined : size;
}

function biggest(sizes: Array<string | undefined>): string | undefined {
  const bytes = parseStorageQuantityToBytes;
  return sizes
    .filter((size): size is string => !!size)
    .sort((a, b) => bytes(b) - bytes(a))[0];
}
