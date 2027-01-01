import { createHash } from 'node:crypto';

/** What opens one bucket the platform backup is written to. */
export interface StoragePlace {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string | null;
  forcePathStyle: boolean;
  accessKey: string;
  secretKey: string;
}

/**
 * Sealed to the operator's key like the key bundle: Flui hands it out and
 * cannot open it again, and only the vault or its recovery copy can.
 */
export interface SealedStorageAccess {
  recipient: string;
  /** Changes when a bucket or its key does. */
  fingerprint: string;
  sealed: string;
}

export function storageFingerprint(places: StoragePlace[]): string {
  const sorted = places
    .map((p) =>
      JSON.stringify([
        p.endpoint,
        p.region,
        p.bucket,
        p.prefix,
        p.accessKey,
        p.secretKey,
      ]),
    )
    .sort((a, b) => a.localeCompare(b));
  return createHash('sha256')
    .update(sorted.join('\n'))
    .digest('hex')
    .slice(0, 32);
}

export function readPlaces(text: string): StoragePlace[] {
  const said = JSON.parse(text) as { places?: StoragePlace[] };
  return (said.places ?? []).filter(
    (p) => p.endpoint && p.bucket && p.accessKey && p.secretKey,
  );
}
