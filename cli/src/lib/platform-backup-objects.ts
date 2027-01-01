const OBJECT =
  /(?:^|\/)platform\/([^/]+)\/([^/]+)\/(keys\/keybundle\.age|db\/flui-pg\.dump\.gz\.enc)$/;

/** One run of a platform backup, found in the bucket with both of its files. */
export interface PlatformBackupObjects {
  installation: string;
  stamp: string;
  bundleKey: string;
  dumpKey: string;
}

/** Newest first. A run missing either file is left out: one cannot open without the other. */
export function completeBackups(keys: string[]): PlatformBackupObjects[] {
  const runs = new Map<string, Partial<PlatformBackupObjects>>();
  for (const key of keys) {
    const match = OBJECT.exec(key);
    if (!match) continue;
    const [, installation, stamp, file] = match;
    const id = `${installation}/${stamp}`;
    const run = runs.get(id) ?? { installation, stamp };
    if (file.startsWith('keys/')) run.bundleKey = key;
    else run.dumpKey = key;
    runs.set(id, run);
  }
  return [...runs.values()]
    .filter((r): r is PlatformBackupObjects => !!r.bundleKey && !!r.dumpKey)
    .sort((a, b) => b.stamp.localeCompare(a.stamp));
}

export function pickBackup(
  found: PlatformBackupObjects[],
  opts: { installation?: string; stamp?: string } = {},
): PlatformBackupObjects {
  const candidates = found.filter(
    (r) =>
      (!opts.installation || r.installation === opts.installation) &&
      (!opts.stamp || r.stamp === opts.stamp),
  );
  if (candidates.length === 0) {
    throw new Error(
      found.length === 0
        ? 'The bucket holds no complete platform backup.'
        : 'No platform backup in the bucket matches what you asked for.',
    );
  }
  const installations = [...new Set(candidates.map((r) => r.installation))];
  if (installations.length > 1) {
    throw new Error(
      `The bucket holds platform backups of ${installations.length} installations: ${installations.join(', ')}. Name one with --installation.`,
    );
  }
  return candidates[0];
}

export type StorageProvider = 'scaleway' | 'hetzner' | 'aws';

const STORAGE_HOSTS: ReadonlyArray<{
  provider: StorageProvider;
  host: RegExp;
}> = [
  { provider: 'scaleway', host: /^s3\.([a-z0-9-]+)\.scw\.cloud$/ },
  { provider: 'hetzner', host: /^([a-z0-9-]+)\.your-objectstorage\.com$/ },
  { provider: 'aws', host: /^s3\.([a-z0-9-]+)\.amazonaws\.com$/ },
];

function hostOf(endpoint: string): string {
  return endpoint.replace(/^https?:\/\//, '').split('/')[0];
}

/** The provider and signing region an object storage address belongs to, when it is one Flui knows. */
export function storageAtEndpoint(
  endpoint: string,
): { provider: StorageProvider; region: string } | undefined {
  const host = hostOf(endpoint);
  for (const { provider, host: pattern } of STORAGE_HOSTS) {
    const region = pattern.exec(host)?.[1];
    if (region) return { provider, region };
  }
  return undefined;
}

const REGION_IN_HOST: readonly RegExp[] = [
  /^s3\.([a-z0-9-]+)(?:\.(?:io|perf))?\.cloud\.ovh\.(?:net|us)$/,
  /\.(?:vh)?compat\.objectstorage\.([a-z0-9-]+)\.(?:oraclecloud\.com|oci\.customer-oci\.com)$/,
];

/** The signing region an object storage address says, when it says one. */
export function regionFromEndpoint(endpoint: string): string | undefined {
  const known = storageAtEndpoint(endpoint)?.region;
  if (known) return known;
  const host = hostOf(endpoint);
  return REGION_IN_HOST.map((pattern) => pattern.exec(host)?.[1]).find(Boolean);
}
