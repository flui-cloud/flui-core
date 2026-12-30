import { ApiClient } from '../api-client';
import { ConfigStorage, StaleKeyFileError } from '../config-storage';
import { openProfileKey } from '../vault/open-profile-key';
import { VaultLockedError } from '../vault/session-key';
import { SeveralAppsError, appByName } from '../app-by-name';

export interface InstallationApi {
  me(): Promise<unknown>;
  clusters(): Promise<Array<{ id: string; name: string }>>;
  apps(
    clusterId: string,
  ): Promise<Array<{ id?: string; name: string; slug?: string }>>;
  agentSkill(): Promise<{ version?: string; content: string }>;
}

export type Connect = (apiUrl: string, apiKey: string) => InstallationApi;

export const connectInstallation: Connect = (apiUrl, apiKey) => {
  const client = new ApiClient({ baseUrl: apiUrl, apiKey, timeout: 15000 });
  return {
    me: () => client.get('/auth/me'),
    clusters: () => client.get('/infrastructure/clusters'),
    apps: (clusterId) =>
      client.get(`/clusters/${encodeURIComponent(clusterId)}/applications`),
    agentSkill: () => client.get('/auth/agent-skill?surface=tool'),
  };
};

export interface AppLocation {
  clusters: string[];
  clusterCount: number;
}

function named(app: string) {
  const needle = app.toLowerCase();
  return (a: { name?: string; slug?: string }) =>
    a.name?.toLowerCase() === needle || a.slug?.toLowerCase() === needle;
}

export async function findApp(
  api: InstallationApi,
  app: string,
): Promise<AppLocation> {
  const clusters = await api.clusters();
  const found: string[] = [];
  for (const cluster of clusters) {
    const apps = await api.apps(cluster.id).catch(() => []);
    if (apps.some(named(app))) found.push(cluster.name);
  }
  return { clusters: found, clusterCount: clusters.length };
}

export interface AppPlace {
  cluster: string;
  clusterId: string;
  appId: string;
}

export async function locateApp(
  api: InstallationApi,
  app: string,
  cluster?: string,
): Promise<AppPlace | { missing: 'cluster' | 'app' }> {
  const clusters = await api.clusters();
  const pool = cluster
    ? clusters.filter(
        (c) =>
          c.id === cluster || c.name?.toLowerCase() === cluster.toLowerCase(),
      )
    : clusters;
  if (!pool.length) return { missing: 'cluster' };
  const places: Array<AppPlace & { isShort: boolean }> = [];
  for (const { id, name } of pool) {
    const apps = await api.apps(id).catch(() => []);
    const found = await appByName(apps, app, async () => []);
    if (!found?.id) continue;
    places.push({
      cluster: name,
      clusterId: id,
      appId: found.id,
      isShort: found.slug?.toLowerCase() === app.toLowerCase(),
    });
  }
  const short = places.filter((p) => p.isShort);
  const [found, ...others] = short.length ? short : places;
  if (!found) return { missing: 'app' };
  if (others.length) {
    throw new SeveralAppsError(
      `"${app}" is on several clusters: ${[found, ...others].map((p) => p.cluster).join(', ')}. Say in the link which cluster it is on.`,
    );
  }
  const { cluster: on, clusterId, appId } = found;
  return { cluster: on, clusterId, appId };
}

export type KeyRead =
  | { ok: true; key: string }
  | { ok: false; problem: string; fix: string };

export type ReadKey = (profile: string) => Promise<KeyRead>;

export const readProfileKey: ReadKey = async (profile) => {
  await openProfileKey(profile);
  try {
    return { ok: true, key: new ConfigStorage(profile).getApiKeyOrThrow() };
  } catch (error) {
    if (
      error instanceof VaultLockedError ||
      error instanceof StaleKeyFileError
    ) {
      return { ok: false, problem: error.message, fix: 'flui vault unlock' };
    }
    return {
      ok: false,
      problem: `Profile "${profile}" holds no API key.`,
      fix: `flui auth login --profile ${profile}`,
    };
  }
};
