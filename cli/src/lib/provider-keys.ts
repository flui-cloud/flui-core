import { ApiClient } from './api-client';
import { CredentialField, CredentialValues } from './installation-providers';

export const KEY_USES = ['storage', 'dns'] as const;
export type KeyUse = (typeof KEY_USES)[number];

const PROVIDERS = ['hetzner', 'scaleway'];
/** The provider is tried out, and every cluster holding a copy is reached. */
const TIMEOUT_MS = 5 * 60_000;

const PAIR: CredentialField[] = [
  { key: 'accessKey', label: 'Access Key ID', secret: false, required: true },
  { key: 'secretKey', label: 'Secret Key', secret: true, required: true },
];
const TOKEN: CredentialField[] = [
  { key: 'apiKey', label: 'API token', secret: true, required: true },
];

export interface DatabaseHoldingOldKey {
  policyId: string;
  name: string;
  enabled: boolean;
  nextRunAt?: string;
}

export interface StorageKeyStatus {
  connected: boolean;
  source?: 'storage' | 'account' | null;
  warning?: string;
  counts?: Record<
    'storage' | 'account' | 'previous' | 'own' | 'databases',
    number
  >;
  databases?: DatabaseHoldingOldKey[];
  destinations?: Array<{
    id: string;
    name: string;
    bucket: string;
    key: 'storage' | 'account' | 'previous' | 'own';
  }>;
}

export interface DnsKeyStatus {
  connected: boolean;
  source: 'dns' | 'account' | null;
  warning?: string;
  note?: string;
  clusters?: Array<{
    id: string;
    name: string;
    state: 'updated' | 'not_used' | 'failed';
    error?: string;
  }>;
}

export interface UpdatedDestinations {
  updated: Array<{ id: string; name: string }>;
  refused: Array<{ id: string; name: string; reason: string }>;
  databases: DatabaseHoldingOldKey[];
  note: string;
}

function assertProvider(provider: string): void {
  if (!PROVIDERS.includes(provider)) {
    throw new Error(
      `Flui takes a separate key only for: ${PROVIDERS.join(', ')}.`,
    );
  }
}

export function keyFields(provider: string, use: KeyUse): CredentialField[] {
  assertProvider(provider);
  return provider === 'hetzner' && use === 'dns' ? TOKEN : PAIR;
}

export class ProviderKeys {
  constructor(private readonly api: ApiClient) {}

  connect(
    provider: string,
    use: KeyUse,
    values: CredentialValues,
  ): Promise<StorageKeyStatus | DnsKeyStatus> {
    const path = use === 'dns' ? 'dns-key' : 'object-storage/connect';
    return this.api.post(`/management/providers/${provider}/${path}`, values, {
      timeoutMs: TIMEOUT_MS,
    });
  }

  storage(provider: string): Promise<StorageKeyStatus> {
    assertProvider(provider);
    return this.api.get(
      `/management/providers/${provider}/object-storage/status`,
    );
  }

  dns(provider: string): Promise<DnsKeyStatus> {
    assertProvider(provider);
    return this.api.get(`/management/providers/${provider}/dns-key`);
  }

  updateDestinations(provider: string): Promise<UpdatedDestinations> {
    assertProvider(provider);
    return this.api.post(
      `/management/providers/${provider}/object-storage/update-destinations`,
      {},
      { timeoutMs: TIMEOUT_MS },
    );
  }

  removeDns(provider: string): Promise<DnsKeyStatus> {
    assertProvider(provider);
    return this.api.delete(`/management/providers/${provider}/dns-key`, {
      timeout: TIMEOUT_MS,
    });
  }
}

const HELD: Record<string, string> = {
  storage: 'storage key',
  account: 'account key',
  previous: 'a key since replaced',
  own: 'a key given for it alone',
};

function databaseLine(d: DatabaseHoldingOldKey): string {
  const next = d.nextRunAt ? ` (${d.nextRunAt})` : '';
  return d.enabled
    ? `Keeps the old key until its next successful backup: ${d.name}${next}`
    : `Keeps the old key, its backups are paused: ${d.name}`;
}

function countLines({ counts }: StorageKeyStatus): string[] {
  if (!counts) return [];
  const { databases, ...destinations } = counts;
  return [
    ...Object.entries(destinations)
      .filter(([, many]) => many > 0)
      .map(([key, many]) => `${many} destination(s): ${HELD[key] ?? key}`),
    ...(databases > 0 ? [`${databases} database(s) keep an older key`] : []),
  ];
}

export function storageLines(status: StorageKeyStatus): string[] {
  const inUse = status.source === 'account' ? 'account key' : 'not connected';
  return [
    `Storage   ${status.connected ? 'its own key' : inUse}`,
    ...[
      ...(status.destinations?.map(
        (d) => `${d.name} (${d.bucket}): ${HELD[d.key] ?? d.key}`,
      ) ?? countLines(status)),
      ...(status.databases ?? []).map(databaseLine),
      ...(status.warning ? [status.warning] : []),
    ].map((line) => `          ${line}`),
  ];
}

export function dnsLines(status: DnsKeyStatus): string[] {
  const inUse = status.source === 'account' ? 'account key' : 'not connected';
  const outcome = {
    updated: () => 'updated',
    not_used: () => 'keeps no copy',
    failed: (error?: string) =>
      `not updated (${error ?? 'unknown error'}): Flui tries again every few minutes`,
  };
  return [
    `DNS       ${status.connected ? 'its own key' : inUse}`,
    ...(status.clusters ?? []).map(
      (c) => `          cluster ${c.name}: ${outcome[c.state](c.error)}`,
    ),
    ...[status.warning, status.note].flatMap((line) =>
      line ? [`          ${line}`] : [],
    ),
  ];
}

export function updatedLines(result: UpdatedDestinations): string[] {
  return [
    result.updated.length === 0
      ? 'No destination had an older key to replace.'
      : `Key in use given to: ${result.updated.map((d) => d.name).join(', ')}`,
    ...result.refused.map((d) => `Left as it was: ${d.name} (${d.reason})`),
    ...result.databases.map(databaseLine),
    ...(result.databases.length > 0 ? [result.note] : []),
  ];
}
