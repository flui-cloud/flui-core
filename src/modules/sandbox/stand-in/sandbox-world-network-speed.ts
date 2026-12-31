/** How far the example fleet is from itself. Nothing is measured to say it. */
import { HISTORY_EVERY_MS } from '../../network-speed/utils/network-history.core';
import {
  MAX_PLACES,
  Place,
  linksOf,
} from '../../network-speed/utils/live-measure.core';
import {
  SANDBOX_EXAMPLE_FLAG,
  SandboxStandInQuery,
} from './sandbox-world-core';
import { WORLD_CLUSTERS, WORLD_SERVERS } from './sandbox-world-topology-fleet';

const POINTS = 96;
const BETWEEN_SERVERS_MS = 0.6;
const BETWEEN_REGIONS_MS: Record<string, number> = {
  'fr-par|nbg1': 13.1,
  'fr-par|fsn1': 14.6,
  'fsn1|nbg1': 3.1,
};

const clusterOf = (query?: SandboxStandInQuery) =>
  typeof query?.cluster === 'string' ? query.cluster : undefined;

function placesOf(cluster?: string): Place[] {
  const at = { running: true, address: null, port: 0, node: null };
  if (!cluster) {
    return WORLD_CLUSTERS.map(({ id, name, provider, region }) => ({
      id,
      name,
      provider,
      region,
      ...at,
    }));
  }
  const home = WORLD_CLUSTERS.find(({ id }) => id === cluster);
  return WORLD_SERVERS.filter(({ clusterId }) => clusterId === cluster)
    .slice(0, MAX_PLACES)
    .map(({ name }) => ({
      id: name,
      name,
      provider: home!.provider,
      region: home!.region,
      ...at,
    }));
}

export function exampleNetworkSpeed(_now: number, query?: SandboxStandInQuery) {
  const places = placesOf(clusterOf(query));
  return {
    places: places.map(({ id, name, provider, region }) => ({
      id,
      name,
      provider,
      region,
      running: true,
      reachable: true,
      [SANDBOX_EXAMPLE_FLAG]: true,
    })),
    links: linksOf(places).map((link) => ({
      ...link,
      [SANDBOX_EXAMPLE_FLAG]: true,
    })),
    left: 0,
    [SANDBOX_EXAMPLE_FLAG]: true,
    live: {
      until: null,
      leftMs: 0,
      askAgainInMs: null,
      notMeasuring: [],
      [SANDBOX_EXAMPLE_FLAG]: true,
    },
  };
}

export function exampleNetworkHistory(
  now: number,
  query?: SandboxStandInQuery,
) {
  const cluster = clusterOf(query);
  const places = placesOf(cluster);
  const regionOf = new Map(places.map(({ id, region }) => [id, region]));
  const last = Math.floor(now / HISTORY_EVERY_MS);
  return Array.from(
    { length: POINTS },
    (_, i) => last - POINTS + 1 + i,
  ).flatMap((slot) =>
    linksOf(places).map(({ id, from, to }, n) => {
      const pair = [regionOf.get(from)!, regionOf.get(to)!]
        .sort((a, b) => a.localeCompare(b))
        .join('|');
      const base = cluster
        ? BETWEEN_SERVERS_MS
        : (BETWEEN_REGIONS_MS[pair] ?? BETWEEN_SERVERS_MS);
      const drift = Math.sin(slot * 0.7 + n) + Math.sin(slot * 0.23 + n * 2);
      return {
        link: id,
        at: new Date(slot * HISTORY_EVERY_MS).toISOString(),
        ms: Math.round(base * (1 + drift * 0.03) * 100) / 100,
        spread: Math.round(base * 6) / 100,
        sent: 5,
        lost: 0,
      };
    }),
  );
}
