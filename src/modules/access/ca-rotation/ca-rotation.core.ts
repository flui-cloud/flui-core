import { LONGEST_CERTIFICATE_SECONDS, trustVersion } from './ca-trust.core';

/**
 * A rotation of the installation's SSH CA, in the order that never leaves a node
 * refusing every signer:
 *
 * - `trust-both`: every node trusts the old and the new key;
 * - `ready`: they all do; the CLI may hand over the new private key;
 * - `promoted`: Flui signs with the new key; the old one stays trusted until
 *   every certificate it signed has expired;
 * - `trust-new`: every node is being told to trust the new key only;
 * - `done`, or `cancelled` before the promotion.
 */
export type CaRotationPhase =
  | 'trust-both'
  | 'ready'
  | 'promoted'
  | 'trust-new'
  | 'done'
  | 'cancelled';

export interface ClusterTrust {
  /** The trust version the cluster was last given. */
  version: string;
  done: string[];
  pending: string[];
  failed: string[];
  /** Why this cluster cannot be reached the usual way, when it cannot. */
  unreachable?: string;
}

export interface CaRotationState {
  phase: CaRotationPhase;
  oldPublicKey: string;
  newPublicKey: string;
  promotedAt?: string;
  clusters: Record<string, ClusterTrust>;
}

export function trustedKeys(state: CaRotationState): string[] {
  switch (state.phase) {
    case 'trust-both':
    case 'ready':
    case 'promoted':
      return [state.oldPublicKey, state.newPublicKey];
    case 'trust-new':
    case 'done':
      return [state.newPublicKey];
    case 'cancelled':
      return [state.oldPublicKey];
  }
}

/** What a node created now must trust: both keys for as long as either may sign. */
export function keysForNewNodes(
  state: CaRotationState | null,
): string[] | null {
  if (!state) return null;
  return trustedKeys(state);
}

/** Whether every cluster has every node on the trust its phase asks for. */
export function everyNodeTrusts(state: CaRotationState): boolean {
  return clustersAt(state.clusters, trustVersion(trustedKeys(state)));
}

/** Whether every cluster is reachable and has every node on `version`. */
export function clustersAt(
  byId: Record<string, ClusterTrust>,
  version: string,
): boolean {
  const clusters = Object.values(byId);
  return (
    clusters.length > 0 &&
    clusters.every(
      (c) =>
        !c.unreachable &&
        c.version === version &&
        c.pending.length === 0 &&
        c.failed.length === 0,
    )
  );
}

/** The phase the rotation moves to on its own, or the same one when it waits. */
export function nextPhase(state: CaRotationState, now: Date): CaRotationPhase {
  switch (state.phase) {
    case 'trust-both':
      return everyNodeTrusts(state) ? 'ready' : 'trust-both';
    case 'promoted': {
      const since = state.promotedAt
        ? Date.parse(state.promotedAt)
        : now.getTime();
      return now.getTime() - since >= LONGEST_CERTIFICATE_SECONDS * 1000
        ? 'trust-new'
        : 'promoted';
    }
    case 'trust-new':
      return everyNodeTrusts(state) ? 'done' : 'trust-new';
    default:
      return state.phase;
  }
}

/** Whether the rotation is still under way, so another may not start. */
export function isActive(phase: CaRotationPhase): boolean {
  return phase !== 'done' && phase !== 'cancelled';
}

const OPENSSH_PUBLIC_KEY =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]+={0,3}( .*)?$/;

/** A single OpenSSH public key line, or null. Comments are dropped. */
export function normalizePublicKey(key: string): string | null {
  const line = key.trim();
  if (line.includes('\n') || !OPENSSH_PUBLIC_KEY.test(line)) return null;
  return line.split(' ').slice(0, 2).join(' ');
}
