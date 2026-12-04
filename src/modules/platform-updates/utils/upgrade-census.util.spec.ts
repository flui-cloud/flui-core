import { PlatformUpgradeMetadata } from '../interfaces/platform-upgrade.interface';
import { GONE_NOTE, clustersToReach, reconnoitre } from './upgrade-census.util';

const ctl = { id: 'ctl', name: 'control', clusterType: 'control' as const };
const w1 = { id: 'w1', name: 'work-1', clusterType: 'workload' as const };
const w2 = { id: 'w2', name: 'work-2', clusterType: 'workload' as const };

function meta(): PlatformUpgradeMetadata {
  const cluster = (
    id: string,
    type: 'control' | 'workload',
    status: string,
  ) => ({
    clusterId: id,
    clusterName: id,
    clusterType: type,
    status,
  });
  return {
    phases: [
      {
        key: 'manifests',
        status: 'done',
        clusters: [cluster('w1', 'workload', 'done')],
      },
      {
        key: 'k3s',
        status: 'pending',
        clusters: [
          cluster('w1', 'workload', 'pending'),
          cluster('ctl', 'control', 'done'),
        ],
      },
      {
        key: 'certificates',
        status: 'failed',
        clusters: [
          cluster('w1', 'workload', 'pending'),
          cluster('ctl', 'control', 'pending'),
        ],
      },
      { key: 'verify', status: 'pending' },
    ],
  } as unknown as PlatformUpgradeMetadata;
}

describe('reconnoitre', () => {
  it('skips, with the reason, a cluster deleted since the plan, only where it was still to be reached', () => {
    const m = meta();
    expect(clustersToReach(m)).toEqual(['w1', 'ctl']);
    expect(reconnoitre(m, new Set(['w1']), [ctl])).toBe(true);

    const status = (key: string) =>
      m.phases
        .find((p) => p.key === key)
        ?.clusters?.map((c) => [c.clusterId, c.status, c.note]);
    expect(status('manifests')).toEqual([['w1', 'done', undefined]]);
    expect(status('k3s')).toEqual([
      ['w1', 'skipped', GONE_NOTE],
      ['ctl', 'done', undefined],
    ]);
    expect(status('certificates')).toEqual([
      ['w1', 'skipped', GONE_NOTE],
      ['ctl', 'pending', undefined],
    ]);
  });

  it('takes in a workload cluster added since, before the control, for cert-manager only', () => {
    const m = meta();
    reconnoitre(m, new Set(), [w1, ctl, w2]);
    expect(
      m.phases
        .find((p) => p.key === 'certificates')
        ?.clusters?.map((c) => c.clusterId),
    ).toEqual(['w1', 'w2', 'ctl']);
    expect(m.phases.find((p) => p.key === 'k3s')?.clusters).toHaveLength(2);
  });

  it('lists every cluster for a cert-manager phase that had none, and changes nothing when all is in place', () => {
    const m = meta();
    m.phases[2].clusters = undefined;
    reconnoitre(m, new Set(), [w1, ctl]);
    expect(m.phases[2].clusters?.map((c) => [c.clusterId, c.status])).toEqual([
      ['w1', 'pending'],
      ['ctl', 'pending'],
    ]);
    expect(reconnoitre(m, new Set(), [w1, ctl])).toBe(false);
  });
});
