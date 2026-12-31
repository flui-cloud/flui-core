import { ClusterType } from '../../clusters/entities/cluster.entity';
import { PLATFORM_COMPONENTS_CATALOG } from './platform-components.catalog';

describe('the components looked for on a cluster', () => {
  it.each([ClusterType.CONTROL, ClusterType.WORKLOAD])(
    'finds Traefik on every node of a %s cluster, as the installer sets it up',
    (type) => {
      const found = PLATFORM_COMPONENTS_CATALOG.filter(
        (c) => c.key === 'traefik' && c.clusterTypes.includes(type),
      );
      expect(found).toHaveLength(1);
      expect(found[0].resources.find((r) => r.workload)?.kind).toBe(
        'DaemonSet',
      );
    },
  );
});
