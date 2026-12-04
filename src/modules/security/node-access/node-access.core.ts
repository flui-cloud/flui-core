import { isIP } from 'node:net';
import { blockedReason } from '../../../common/net/egress-guard';

export const SSH_LOGINS_SERIES = 'flui:ssh_logins:5m';
export const NEW_ADDRESS_ALERT = 'FluiNodeLoginFromNewAddress';
export const WITHOUT_CERTIFICATE_ALERT = 'FluiNodeLoginWithoutCertificate';
export const LOGIN_ATTEMPTS_ALERT = 'FluiNodeLoginAttempts';
export const NEW_ADDRESS_FINGERPRINT = 'node-access-address:';

/** One account signing in to one node from one address, as the recording rule counts it. */
export interface Sighting {
  clusterId: string;
  node: string;
  user: string;
  address: string;
  /** Signed in with a certificate of Flui's CA rather than a key or a password. */
  certificate: boolean;
}

/** Skips a series without the labels a sighting needs, or with an address that is not one. */
export function sightingsOf(
  series: Array<{ metric: Record<string, string | undefined> }>,
): Sighting[] {
  const out: Sighting[] = [];
  for (const { metric } of series) {
    const { cluster_id, hostname, user, source_ip, key_type } = metric;
    if (!cluster_id || !hostname || !user || !source_ip) continue;
    if (isIP(source_ip) === 0) continue;
    out.push({
      clusterId: cluster_id,
      node: hostname,
      user,
      address: source_ip,
      certificate:
        metric.method === 'publickey' && !!key_type?.endsWith('-CERT'),
    });
  }
  return out;
}

/**
 * A place a person can sign in from: a public address that is none of this
 * installation's nodes. Pod, private and overlay addresses are Flui reaching
 * its own nodes from inside — the API's pod changes address at every restart.
 */
export function isOutsideAddress(
  address: string,
  ownAddresses: ReadonlySet<string>,
): boolean {
  return (
    isIP(address) !== 0 &&
    blockedReason(address) === null &&
    !ownAddresses.has(address)
  );
}

export interface KnownAddress {
  id: string;
  clusterId: string;
  address: string;
  known: boolean;
}

export interface SightingPlan {
  /** First time on their cluster; `known` when they are not a place a person signs in from. */
  added: Array<{ sighting: Sighting; known: boolean }>;
  /** Already on record, seen again. */
  seen: Array<{ id: string; sighting: Sighting }>;
  /** Unknown addresses a certificate signed in from this round, by `clusterId|address`. */
  announce: string[];
}

export const addressKey = (clusterId: string, address: string) =>
  `${clusterId}|${address}`;

/**
 * What a round of sightings changes. A sign-in without a certificate is not
 * announced here: it already raises its own critical alert, address included.
 */
export function planSightings(
  sightings: Sighting[],
  existing: KnownAddress[],
  ownAddresses: ReadonlySet<string>,
): SightingPlan {
  const onRecord = new Map(
    existing.map((row) => [addressKey(row.clusterId, row.address), row]),
  );
  const byKey = new Map<string, Sighting[]>();
  for (const s of sightings) {
    const key = addressKey(s.clusterId, s.address);
    byKey.set(key, [...(byKey.get(key) ?? []), s]);
  }

  const plan: SightingPlan = { added: [], seen: [], announce: [] };
  for (const [key, group] of byKey) {
    const latest = group.find((s) => s.certificate) ?? group[0];
    const row = onRecord.get(key);
    const known = row
      ? row.known
      : !isOutsideAddress(latest.address, ownAddresses);
    if (row) plan.seen.push({ id: row.id, sighting: latest });
    else plan.added.push({ sighting: latest, known });
    if (!known && group.some((s) => s.certificate)) plan.announce.push(key);
  }
  return plan;
}
