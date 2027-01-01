import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogAppType } from '../../catalog/enums/catalog-app-type.enum';
import type {
  CatalogEnvVar,
  CatalogImageSource,
  CatalogManifest,
  CatalogVolume,
} from '../../catalog/interfaces/catalog-manifest.interface';
import type { RestoredInstall } from '../../catalog/utils/restored-manifest.util';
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
  resources?: RestoredInstall['resources'];
  projectId?: string;
}

type SourceRow = Pick<
  ApplicationEntity,
  'labels' | 'imageRef' | 'volumes' | 'projectId'
> &
  Partial<Pick<ApplicationEntity, 'resources'>>;

export function backupSourceOf(app: SourceRow): BackupSource {
  const catalogApp = app.labels?.['flui.cloud/catalog-app'];
  const component = app.labels?.['flui.cloud/composed-component'];
  const { cpu, memory } = app.resources ?? {};
  const volumeSize = biggest((app.volumes ?? []).map((v) => v.size));
  return {
    ...(catalogApp ? { catalogApp } : {}),
    ...(catalogApp && component ? { component } : {}),
    ...(app.imageRef ? { image: app.imageRef } : {}),
    ...(volumeSize ? { volumeSize } : {}),
    ...(cpu || memory
      ? { resources: { ...(cpu && { cpu }), ...(memory && { memory }) } }
      : {}),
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

/** Its tables belong to an extension that keeps their list, which `pg_dump` leaves out. */
export const isBehindFerretDb = (image?: string): boolean =>
  nameOf(image) === 'postgres-documentdb';

/** What whoever keeps or asks for a backup has to know about it before they need it. */
export interface BackupWarning {
  message: string;
  detail: string;
}

/** Where a FerretDB that was not installed from the catalog goes back. */
export const FERRETDB_ENTRY = { slug: 'ferretdb', component: 'db' };

/** Written on the backup by whoever takes it, whatever becomes of the log of its job. */
export const DOCUMENTS = 'documents';

/**
 * Whether a backup of FerretDB has the names of its collections. One without
 * them says what it counted and not how it was written, or not even where it
 * came from. `unknown` is for whoever loads it, who sees what is in it.
 */
export function namesIn(
  summary: Record<string, unknown> | null | undefined,
): 'held' | 'none' | 'unknown' {
  const contents = contentsOf(summary);
  if (summary?.format === DOCUMENTS || contents?.documents !== undefined) {
    return 'held';
  }
  if (summary?.format) return 'unknown';
  return contents || !summary?.source ? 'none' : 'unknown';
}

export const holdsNoNames = (
  image: string | undefined,
  summary: Record<string, unknown> | null | undefined,
): boolean => isBehindFerretDb(image) && namesIn(summary) === 'none';

export const NO_NAMES =
  'This backup of FerretDB does not hold the names of its collections, so it cannot be restored';
export const WHAT_DOES =
  'A new backup can be, and so can a copy of its volume made with the database stopped. This one is kept: the documents are still in it';

/** Of its database, which is what a backup holds and what a restore installs. */
export const WITHOUT_FERRETDB =
  'What comes back is the PostgreSQL behind FerretDB, without a FerretDB in front of it. To read the documents, give its address and password to one, in FERRETDB_POSTGRESQL_URL.';

/** Of a database whose newest dump could not bring it back. */
export const NEWEST_HAS_NO_NAMES: BackupWarning = {
  message:
    'The newest backup of this database cannot be restored. Take a new one.',
  detail: `${NO_NAMES}. ${WHAT_DOES}.`,
};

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
