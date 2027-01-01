import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import {
  SecureKeyFile,
  identitiesIn,
  openPlatformDump,
} from '../platform-dump';
import type { SealedStorageAccess } from '../../../../src/modules/backups/utils/storage-access.util';
import { loadAge } from '../load-age';
import { promptMaskedInput } from '../prompts';
import {
  KeptStorageAccess,
  storageInRecovery,
} from '../vault/kept-storage-access';
import { SealedPlatformIdentity } from '../vault/sealed-platform-identity';
import { DEFAULT_PLATFORM_DATABASES, OpenedBackup } from './opened-backup';

export { loadAge };

/**
 * The platform keys handed from `flui env rebuild` to the steps it runs, so a
 * recovery copy is unlocked once for the whole rebuild. They live only in the
 * environment of those child processes.
 */
export const PLATFORM_IDENTITIES_VAR = 'FLUI_PLATFORM_IDENTITIES';

const SERVER_DATABASES = new Set(['postgres', 'template0', 'template1']);

export interface CapturedClusterSecret {
  namespace: string;
  name: string;
  data: Record<string, string>;
}

export interface KeyBundleManifest {
  version: number;
  createdAt: string;
  masterEnvId: string;
  dek: string;
  encryptionKey: string;
  encryptionKeyFingerprint: string;
  sshKeyEncryptionKey: string | null;
  sshCa?: { privateKey: string; publicKey: string | null; source: string };
  zitadelPat: string | null;
  clusterSecrets?: CapturedClusterSecret[];
  secureKeys?: SecureKeyFile[];
  databases: string[];
  zitadelCovered: boolean;
  insecureDefaults: string[];
}

export class SealedBackupError extends Error {}

interface PlatformKeySource {
  identityFile?: string;
  passphrase?: string;
  profile: string;
  promptOut?: NodeJS.WriteStream;
}

export interface PlatformKeys {
  identities: string[];
  /** Null when whoever wrote it did not know the storage yet. */
  storage: SealedStorageAccess | null;
}

/**
 * The age keys that open a platform backup: handed down by `env rebuild`, the
 * recovery copy when one is given, otherwise the keys kept in the vault.
 */
export async function platformIdentities(
  opts: PlatformKeySource,
): Promise<string[]> {
  const handed = identitiesIn(process.env[PLATFORM_IDENTITIES_VAR] ?? '');
  if (handed.length) return handed;
  return (await platformKeys(opts)).identities;
}

/** The same keys, with what opens the storage the backup is in. */
export async function platformKeys(
  opts: PlatformKeySource,
): Promise<PlatformKeys> {
  if (opts.identityFile) {
    return openRecoveryCopy(opts.identityFile, opts.passphrase, opts.promptOut);
  }
  try {
    return {
      identities: new SealedPlatformIdentity(opts.profile).identities(),
      storage: new KeptStorageAccess(opts.profile).read(),
    };
  } catch (err) {
    throw new SealedBackupError(
      `${(err as Error).message}\n  Or open the recovery copy instead: --identity <file>`,
    );
  }
}

async function openRecoveryCopy(
  file: string,
  provided?: string,
  promptOut?: NodeJS.WriteStream,
): Promise<PlatformKeys> {
  const passphrase =
    provided ??
    (await promptMaskedInput(
      'Passphrase of the recovery copy (your vault passphrase)',
      promptOut,
    ));
  if (!passphrase) {
    throw new SealedBackupError('A passphrase is required to open the copy.');
  }
  try {
    const age = await loadAge();
    const decrypter = new age.Decrypter();
    decrypter.addPassphrase(passphrase);
    const opened = await decrypter.decrypt(
      age.armor.decode(fs.readFileSync(file, 'utf-8')),
    );
    const text = new TextDecoder().decode(opened);
    const identities = identitiesIn(text);
    if (identities.length === 0) throw new Error('it holds no age key');
    return { identities, storage: storageInRecovery(text) };
  } catch (err) {
    throw new SealedBackupError(
      `Could not open the recovery copy — wrong passphrase, or not a recovery copy: ${(err as Error).message}`,
    );
  }
}

export async function openKeyBundle(
  identities: string[],
  bundlePath: string,
): Promise<KeyBundleManifest> {
  try {
    const age = await loadAge();
    const decrypter = new age.Decrypter();
    for (const identity of identities) decrypter.addIdentity(identity);
    const gz = await decrypter.decrypt(
      new Uint8Array(fs.readFileSync(bundlePath)),
    );
    return JSON.parse(gunzipSync(Buffer.from(gz)).toString('utf-8'));
  } catch (err) {
    const keys =
      identities.length === 1
        ? 'this key'
        : `any of these ${identities.length} keys`;
    throw new SealedBackupError(
      `Could not open the key bundle with ${keys}: ${(err as Error).message}`,
    );
  }
}

/** The dump is decrypted when it is read, and only into memory. */
export function openedFromBundle(
  manifest: KeyBundleManifest,
  files: { bundle: string; dump: string },
): OpenedBackup {
  const dek = Buffer.from(manifest.dek, 'hex');
  const dump = path.resolve(files.dump);
  return {
    origin: path.dirname(dump),
    sql: () => Readable.from([openPlatformDump(fs.readFileSync(dump), dek)]),
    masterEnvId: manifest.masterEnvId,
    createdAt: manifest.createdAt,
    databases: (manifest.databases?.length
      ? manifest.databases
      : DEFAULT_PLATFORM_DATABASES
    ).filter((db) => !SERVER_DATABASES.has(db)),
    encryptionKey: manifest.encryptionKey,
    sshKeyEncryptionKey: manifest.sshKeyEncryptionKey ?? undefined,
    zitadelPat: manifest.zitadelPat ?? undefined,
    zitadelMasterkey: (manifest.clusterSecrets ?? []).find(
      (s) => s.name === 'zitadel-secrets',
    )?.data?.masterkey,
    secureKeys: manifest.secureKeys ?? [],
    sshCa: manifest.sshCa?.privateKey
      ? {
          privateKey: manifest.sshCa.privateKey,
          publicKey: manifest.sshCa.publicKey,
        }
      : undefined,
  };
}

/** Proves the dump opens with the bundle's key, holding the result only long enough to measure it. */
export function checkDumpOpens(
  manifest: KeyBundleManifest,
  dumpPath: string,
): number {
  return openPlatformDump(
    fs.readFileSync(dumpPath),
    Buffer.from(manifest.dek, 'hex'),
  ).length;
}
