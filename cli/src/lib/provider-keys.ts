import { ApiClient, ApiError } from './api-client';
import { CredentialField, CredentialValues } from './installation-providers';
import { StorageKeyForm, StorageKeyInput } from './storage-key-form';

export const KEY_USES = ['storage', 'dns', 'models'] as const;
export type KeyUse = (typeof KEY_USES)[number];

/** They take a key for DNS, and took one for storage before there was a form. */
const BUILT_IN = ['hetzner', 'scaleway'];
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
  region?: string;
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

export function hasDnsKey(provider: string): boolean {
  return BUILT_IN.includes(provider);
}

function assertDns(provider: string): void {
  if (!hasDnsKey(provider)) {
    throw new Error(
      `Flui takes a separate key for DNS only for: ${BUILT_IN.join(', ')}.`,
    );
  }
}

export function dnsKeyFields(provider: string): CredentialField[] {
  assertDns(provider);
  return provider === 'hetzner' ? TOKEN : PAIR;
}

const NOT_ACCEPTED_YET = 'STORAGE_KEY_NOT_ACCEPTED_YET';
const ASK_AGAIN_MS = 10_000;

const notAcceptedYet = (error: unknown) =>
  error instanceof ApiError && error.details?.code === NOT_ACCEPTED_YET;

/** Nest's own words for a route that is not there, unlike a provider that is not. */
const hasNoForms = (error: unknown) =>
  error instanceof ApiError &&
  error.statusCode === 404 &&
  error.message.includes('Cannot GET');

const storageOf = (provider: string) =>
  `/management/providers/${encodeURIComponent(provider)}/object-storage`;

export class ProviderKeys {
  constructor(private readonly api: ApiClient) {}

  async storageForm(provider: string): Promise<StorageKeyForm> {
    try {
      return await this.api.get(`${storageOf(provider)}/form`);
    } catch (error) {
      if (!hasNoForms(error)) throw error;
      if (BUILT_IN.includes(provider)) {
        return { provider, name: provider, fields: PAIR, regions: [] };
      }
      throw new Error(
        `This installation cannot keep backups at ${provider} yet: update Flui first.`,
      );
    }
  }

  connectStorage(
    provider: string,
    input: StorageKeyInput,
  ): Promise<StorageKeyStatus> {
    return this.api.post(`${storageOf(provider)}/connect`, input, {
      timeoutMs: TIMEOUT_MS,
    });
  }

  /** Sends the key again while the provider does not know it yet. */
  async connectNewStorageKey(
    { provider, settlesInSeconds = 0 }: StorageKeyForm,
    input: StorageKeyInput,
    waiting: () => void,
  ): Promise<StorageKeyStatus> {
    const until = Date.now() + settlesInSeconds * 1000;
    for (;;) {
      try {
        return await this.connectStorage(provider, input);
      } catch (error) {
        if (!notAcceptedYet(error) || Date.now() >= until) throw error;
      }
      waiting();
      await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
    }
  }

  connectDns(
    provider: string,
    values: CredentialValues,
  ): Promise<DnsKeyStatus> {
    return this.api.post(`/management/providers/${provider}/dns-key`, values, {
      timeoutMs: TIMEOUT_MS,
    });
  }

  storage(provider: string): Promise<StorageKeyStatus> {
    return this.api.get(`${storageOf(provider)}/status`);
  }

  dns(provider: string): Promise<DnsKeyStatus> {
    assertDns(provider);
    return this.api.get(`/management/providers/${provider}/dns-key`);
  }

  updateDestinations(provider: string): Promise<UpdatedDestinations> {
    return this.api.post(
      `${storageOf(provider)}/update-destinations`,
      {},
      { timeoutMs: TIMEOUT_MS },
    );
  }

  removeDns(provider: string): Promise<DnsKeyStatus> {
    assertDns(provider);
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
    `Storage   ${status.connected ? 'its own key' : inUse}${status.region ? ` (${status.region})` : ''}`,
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
