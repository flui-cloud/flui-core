import {
  certificateClusterFor,
  certificatesPhaseFor,
  unreadableCertificateCluster,
} from './certificate-phase.util';

const w1 = { id: 'w1', name: 'work-1', clusterType: 'workload' as const };
const ctl = { id: 'ctl', name: 'control', clusterType: 'control' as const };
const change = {
  deployment: 'cert-manager',
  name: 'cert-manager',
  from: 'quay.io/jetstack/cert-manager-controller:v1.17.1',
  to: 'quay.io/jetstack/cert-manager-controller:v1.21.3',
};

describe('certificatesPhaseFor', () => {
  it('runs for the clusters that are behind and says what moves on each', () => {
    const phase = certificatesPhaseFor([
      certificateClusterFor(w1, { supported: true, changes: [change] }),
      certificateClusterFor(ctl, { supported: true, changes: [] }),
    ]);
    expect(phase.willRun).toBe(true);
    expect(phase.summary).toBe(
      'work-1: cert-manager v1.17.1 → v1.21.3. Workload clusters first, the control last.',
    );
    expect(phase.clusters?.map((c) => c.upToDate)).toEqual([false, true]);
  });

  it('has nothing to do when every cluster is in line', () => {
    const phase = certificatesPhaseFor([
      certificateClusterFor(ctl, { supported: true, changes: [] }),
    ]);
    expect(phase.willRun).toBe(false);
    expect(phase.blockers).toEqual([]);
  });

  it('turns a cluster it cannot read into a blocker', () => {
    const phase = certificatesPhaseFor([
      unreadableCertificateCluster(w1, 'connect ETIMEDOUT'),
    ]);
    expect(phase.willRun).toBe(false);
    expect(phase.blockers).toEqual([
      {
        phase: 'certificates',
        message: 'cert-manager on work-1 could not be read: connect ETIMEDOUT',
      },
    ]);
  });
});
