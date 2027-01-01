import type {
  SealedStorageAccess,
  StoragePlace,
} from '../../../../src/modules/backups/utils/storage-access.util';
import { hostOf, openStorageAccess } from '../vault/kept-storage-access';
import { runChild } from './rebuild-child';

export interface KeptBackup {
  identities: string[];
  storage: SealedStorageAccess | null;
  /** Whose copy this is, in words: several installations can share a vault. */
  from: string;
  asked: { bucket?: string; endpoint?: string };
  out: string;
  log: (line: string) => void;
}

const NAME_IT = 'pass --bucket and --endpoint';

/**
 * Fetches the backup from the storages the vault or its recovery copy knew,
 * trying each: the one at the lost provider may be gone with it. Returns what
 * to tell the person when none gave it back.
 */
export async function downloadKeptBackup(
  kept: KeptBackup,
  run: typeof runChild = runChild,
  open: typeof openStorageAccess = openStorageAccess,
): Promise<string | null> {
  let places: StoragePlace[];
  try {
    places = kept.storage ? await open(kept.identities, kept.storage) : [];
  } catch {
    return `What ${kept.from} keeps about the storage of the backup cannot be opened: ${NAME_IT}.`;
  }
  const { bucket, endpoint } = kept.asked;
  const tried = places.filter(
    (p) =>
      (!bucket || p.bucket === bucket) &&
      (!endpoint || hostOf(p.endpoint) === hostOf(endpoint)),
  );
  if (!tried.length) {
    return `Nothing in ${kept.from} says where that backup is: ${NAME_IT}.`;
  }
  for (const place of tried) {
    kept.log(
      `The backup should be in ${place.bucket}, at ${place.endpoint}, as ${kept.from} says.`,
    );
    const exit = await run(downloadArgs(place, kept.out), {
      ...process.env,
      FLUI_STORAGE_ACCESS_KEY: place.accessKey,
      FLUI_STORAGE_SECRET_KEY: place.secretKey,
    });
    if (exit === 0) return null;
  }
  return `No storage known to ${kept.from} gave the backup back. If it is somewhere else, ${NAME_IT}.`;
}

function downloadArgs(place: StoragePlace, out: string): string[] {
  return [
    'backup',
    'platform',
    'download',
    '--bucket',
    place.bucket,
    '--endpoint',
    place.endpoint,
    '--region',
    place.region,
    ...(place.prefix ? ['--prefix', place.prefix] : []),
    '--out',
    out,
    '--force',
  ];
}
