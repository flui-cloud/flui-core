jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterOrchestrationService } from './cluster-orchestration.service';
import { ManagementAddressResolver } from '../../shared/services/management-address.resolver';
import { ClusterType } from '../entities/cluster.entity';

const control = {
  name: 'control',
  provider: 'hetzner',
  clusterType: ClusterType.CONTROL,
  masterIpAddress: '198.51.100.7',
  masterPrivateIp: '10.0.0.2',
  metadata: { vnetConfig: { vnetId: 'v1', subnetId: 's1' } },
};

const ownServer = {
  id: 'c-own',
  name: 'edge',
  provider: 'byos',
  clusterType: ClusterType.WORKLOAD,
  metadata: { byos: { host: '203.0.113.10' } },
};

describe('the telemetry address a new workload is installed with', () => {
  const build = (overlay: unknown) => {
    const svc = Object.create(ClusterOrchestrationService.prototype);
    Object.assign(svc, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      managementAddress: new ManagementAddressResolver(),
      wgPeers: { overlayFor: jest.fn().mockResolvedValue(overlay) },
      getControlCluster: jest.fn().mockResolvedValue(control),
    });
    return svc as {
      resolveControlClusterIp(c: unknown): Promise<string | undefined>;
    };
  };

  afterEach(() => {
    delete process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC;
  });

  it('is the control on the Flui network when its public ingest is closed, before any handshake', async () => {
    const svc = build({ controlAddress: '10.250.0.1', enrolled: false });
    await expect(svc.resolveControlClusterIp(ownServer)).resolves.toBe(
      '10.250.0.1',
    );
  });

  it('stays the public address when the control admits telemetry there', async () => {
    process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC = 'true';
    const svc = build({ controlAddress: '10.250.0.1', enrolled: false });
    await expect(svc.resolveControlClusterIp(ownServer)).resolves.toBe(
      '198.51.100.7',
    );
  });

  it('stays the public address when the Flui network is off', async () => {
    const svc = build(undefined);
    await expect(svc.resolveControlClusterIp(ownServer)).resolves.toBe(
      '198.51.100.7',
    );
  });
});
