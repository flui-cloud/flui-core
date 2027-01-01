import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  SealedStorageAccess,
  StoragePlace,
  readPlaces,
} from '../../../../src/modules/backups/utils/storage-access.util';
import { loadAge } from '../load-age';
import { ProfileManager } from '../profile-manager';

const IN_RECOVERY = '# flui-storage ';

/**
 * Where this profile's platform backup is and what opens it, sealed to the
 * platform key. The installation has the only other copy, and a rebuild starts
 * once the installation is gone.
 */
export class KeptStorageAccess {
  private readonly dir: string;
  private readonly path: string;

  constructor(
    profile: string = ProfileManager.getActiveProfile(),
    profileDir: string = ProfileManager.getProfileDir(profile),
  ) {
    this.dir = join(profileDir, 'platform-backup');
    this.path = join(this.dir, 'storage.json');
  }

  read(): SealedStorageAccess | null {
    if (!existsSync(this.path)) return null;
    try {
      const kept = JSON.parse(readFileSync(this.path, 'utf-8'));
      return kept.sealed && kept.fingerprint ? kept : null;
    } catch {
      return null;
    }
  }

  keep(access: SealedStorageAccess): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(access, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

/** What goes in a recovery copy: every key, then the storage they open. */
export function recoveryText(
  identities: string[],
  access: SealedStorageAccess | null,
): string {
  const storage = access
    ? [
        IN_RECOVERY +
          Buffer.from(JSON.stringify(access), 'utf-8').toString('base64'),
      ]
    : [];
  return `${[...identities, ...storage].join('\n')}\n`;
}

/** Null for a copy written before the storage was part of it. */
export function storageInRecovery(text: string): SealedStorageAccess | null {
  const line = text.split('\n').find((l) => l.startsWith(IN_RECOVERY));
  if (!line) return null;
  try {
    const kept = JSON.parse(
      Buffer.from(line.slice(IN_RECOVERY.length), 'base64').toString('utf-8'),
    );
    return kept?.sealed && kept.fingerprint ? kept : null;
  } catch {
    return null;
  }
}

export async function openStorageAccess(
  identities: string[],
  access: SealedStorageAccess,
): Promise<StoragePlace[]> {
  const age = await loadAge();
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const opened = await decrypter.decrypt(
    new Uint8Array(Buffer.from(access.sealed, 'base64')),
  );
  return readPlaces(new TextDecoder().decode(opened));
}

export function placeOf(
  places: StoragePlace[],
  asked: { bucket: string; endpoint: string },
): StoragePlace | undefined {
  return places.find(
    (p) =>
      p.bucket === asked.bucket &&
      hostOf(p.endpoint) === hostOf(asked.endpoint),
  );
}

export function hostOf(address: string): string {
  return address
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}
