import { ClusterTrust, clustersAt } from './ca-rotation.core';
import { handoverVersion } from './ca-trust.core';

/**
 * After a rebuild the records name the lost installation's SSH CA, which the
 * servers that outlived it still trust, while the new installation signs with
 * its own. The handover takes the lost CA out of every node's trust and puts
 * the new one in; once every node has it, the lost CA's private key is
 * forgotten.
 */
export type CaHandoverPhase = 'retrust' | 'done';

export interface CaHandoverState {
  phase: CaHandoverPhase;
  lostPublicKey: string;
  publicKey: string;
  clusters: Record<string, ClusterTrust>;
}

export function handoverVersionOf(state: CaHandoverState): string {
  return handoverVersion([state.lostPublicKey], [state.publicKey]);
}

export function everyNodeHandedOver(state: CaHandoverState): boolean {
  return clustersAt(state.clusters, handoverVersionOf(state));
}

/** The clusters still holding the handover back, with why, for the person following it. */
export function waitingClusters(state: CaHandoverState): string[] {
  const version = handoverVersionOf(state);
  return Object.entries(state.clusters)
    .filter(
      ([, c]) =>
        c.unreachable ||
        c.version !== version ||
        c.pending.length ||
        c.failed.length,
    )
    .map(([id]) => id);
}
