import {
  CaHandoverState,
  everyNodeHandedOver,
  waitingClusters,
} from './ca-handover.core';
import { handoverVersion, handoverManifest } from './ca-trust.core';

const LOST = 'ssh-ed25519 AAAAlost';
const OWN = 'ssh-ed25519 AAAAown';
const VERSION = handoverVersion([LOST], [OWN]);

const state = (clusters: CaHandoverState['clusters']): CaHandoverState => ({
  phase: 'retrust',
  lostPublicKey: LOST,
  publicKey: OWN,
  clusters,
});

describe('SSH CA handover', () => {
  it('is done only once every cluster has every node on the handover', () => {
    const done = { version: VERSION, done: ['n1'], pending: [], failed: [] };
    expect(everyNodeHandedOver(state({ c1: done }))).toBe(true);
    expect(everyNodeHandedOver(state({}))).toBe(false);
    const waiting = state({
      c1: done,
      c2: { ...done, pending: ['n2'] },
      c3: { ...done, unreachable: 'No kubeconfig is recorded.' },
    });
    expect(everyNodeHandedOver(waiting)).toBe(false);
    expect(waitingClusters(waiting)).toEqual(['c2', 'c3']);
  });

  it('compares keys without their comments', () => {
    expect(handoverVersion([`${LOST} a`], [`${OWN} b`])).toBe(VERSION);
  });

  it('runs the handover script through the trust Plan the rotation uses', () => {
    const manifest = handoverManifest([LOST], [OWN]);
    expect(manifest).toContain('name: flui-ssh-ca-trust');
    expect(manifest).toContain(`version: ${VERSION}`);
    expect(manifest).toContain('hand-over.sh');
  });
});
