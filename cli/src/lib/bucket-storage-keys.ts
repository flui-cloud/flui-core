import { storageAtEndpoint } from './platform-backup-objects';

export interface StorageKeys {
  accessKey: string;
  secretKey: string;
}

export interface StorageKeySources {
  env: NodeJS.ProcessEnv;
  /** What the vault keeps for this very bucket. */
  keptInVault?: () => Promise<Partial<StorageKeys> | null>;
  scalewayKeyInProfile: () => Partial<StorageKeys> | null;
  ask: (label: string) => Promise<string>;
  say: (line: string) => void;
}

/**
 * The keys that open a backup bucket once the installation that held them is
 * gone. A Scaleway API key opens its object storage too, so the one this
 * profile already holds is used; Hetzner's API token does not, so its bucket
 * keys are asked for by name.
 */
export async function bucketStorageKeys(
  endpoint: string,
  sources: StorageKeySources,
): Promise<StorageKeys> {
  const { FLUI_STORAGE_ACCESS_KEY, FLUI_STORAGE_SECRET_KEY } = sources.env;
  if (FLUI_STORAGE_ACCESS_KEY && FLUI_STORAGE_SECRET_KEY) {
    return {
      accessKey: FLUI_STORAGE_ACCESS_KEY,
      secretKey: FLUI_STORAGE_SECRET_KEY,
    };
  }

  const kept = await sources.keptInVault?.();
  if (kept?.accessKey && kept.secretKey) {
    sources.say('Reading the bucket with the keys kept in your vault.');
    return { accessKey: kept.accessKey, secretKey: kept.secretKey };
  }

  const provider = storageAtEndpoint(endpoint)?.provider;
  if (provider === 'scaleway') {
    const stored = sources.scalewayKeyInProfile();
    if (stored?.accessKey && stored.secretKey) {
      sources.say(
        'Reading the bucket with the Scaleway key stored in this profile.',
      );
      return { accessKey: stored.accessKey, secretKey: stored.secretKey };
    }
    sources.say(
      'This profile holds no Scaleway key. Store it with `flui config set scaleway` so a rebuild does not ask again, or type it now.',
    );
    return {
      accessKey: await sources.ask('Scaleway Access Key ID: '),
      secretKey: await sources.ask('Scaleway Secret Key: '),
    };
  }

  if (provider === 'hetzner') {
    sources.say(
      "Hetzner's API token does not open object storage: type the S3 keys of the project that holds the bucket.",
    );
    return {
      accessKey: await sources.ask('Hetzner object storage access key: '),
      secretKey: await sources.ask('Hetzner object storage secret key: '),
    };
  }

  return {
    accessKey: await sources.ask('Object storage access key: '),
    secretKey: await sources.ask('Object storage secret key: '),
  };
}
