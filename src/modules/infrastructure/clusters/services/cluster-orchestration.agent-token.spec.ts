jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterOrchestrationService } from './cluster-orchestration.service';
import { HaNodeRole } from '../utils/ha-node-role';

/**
 * Every server added to a cluster goes through here, whoever asked for it: a
 * person, the autoscaling, or the creation itself.
 */
describe('ClusterOrchestrationService — the token a new server joins with', () => {
  const OLD = {
    id: 'c1',
    name: 'lab',
    provider: 'hetzner',
    region: 'nbg1',
    nodeSize: 'cx23',
    clusterType: 'workload',
    masterPrivateIp: '10.0.0.2',
    k3sTokenEncrypted: 'sealed:server',
    sharedStorageEnabled: false,
  };
  const RECENT = { ...OLD, k3sAgentTokenEncrypted: 'sealed:agent' };

  function build() {
    const generateWorkerScript = jest.fn().mockRejectedValue(new Error('stop'));
    const service = Object.create(
      ClusterOrchestrationService.prototype,
    ) as ClusterOrchestrationService;
    Object.assign(service, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      encryptionService: { decrypt: (v: string) => v.replace('sealed:', '') },
      caManager: { nodeTrustKeys: async () => 'ca-pub' },
      k3sScriptService: { generateWorkerScript },
      nextWorkerIndex: async () => 1,
      topologyOf: () => null,
      ensureNodeRecord: async () => ({ id: 'n1', metadata: {} }),
      resolveWorkerObservabilityIp: async () => '10.0.0.9',
      overlayPlanFor: async () => ({ mode: 'overlay', peers: [] }),
      hostFirewallAtBoot: async () => undefined,
      fluiAccessSourcesNow: async () => [],
      joiningServerEncrypts: async () => true,
    });
    return { service, generateWorkerScript };
  }

  async function tokensHandedOver(cluster: unknown, role: HaNodeRole | null) {
    const { service, generateWorkerScript } = build();
    await expect(
      service.createWorkerNodes(
        cluster as never,
        1,
        'op-1',
        [],
        null,
        null,
        role,
      ),
    ).rejects.toThrow('stop');
    const { k3sToken, k3sAgentToken } = generateWorkerScript.mock.calls[0][0];
    return { k3sToken, k3sAgentToken };
  }

  it('is the workers own on a cluster that has one', async () => {
    expect(await tokensHandedOver(RECENT, null)).toEqual({
      k3sToken: 'agent',
      k3sAgentToken: undefined,
    });
  });

  it('stays the only one of an older cluster', async () => {
    expect(await tokensHandedOver(OLD, null)).toEqual({
      k3sToken: 'server',
      k3sAgentToken: undefined,
    });
  });

  it('comes with the workers one for a server of the control plane', async () => {
    expect(await tokensHandedOver(RECENT, 'server')).toEqual({
      k3sToken: 'server',
      k3sAgentToken: 'agent',
    });
  });

  it('is both for the first server, which decides what the others may join with', async () => {
    const { service } = build();
    const generateMasterScript = jest.fn().mockRejectedValue(new Error('stop'));
    Object.assign(service, {
      k3sScriptService: { generateMasterScript },
      updateOperationProgress: async () => undefined,
      loadCaKeyPair: async () => ({ caPublicKey: 'pub', caPrivateKey: '' }),
      resolveControlClusterIp: async () => '10.0.0.9',
      ensureBootstrapKey: async () => ({ id: 'k1' }),
      providerFactory: { getProvider: () => ({}) },
      nodePriceService: {},
    });
    await expect(
      service.createMasterNode(RECENT as never, 'op-1'),
    ).rejects.toThrow('stop');
    expect(generateMasterScript.mock.calls[0][0]).toMatchObject({
      k3sToken: 'server',
      k3sAgentToken: 'agent',
    });
  });

  it('is the workers own for a machine the operator brings', async () => {
    const { service, generateWorkerScript } = build();
    await expect(
      service.prepareByosWorker(RECENT as never, 'edge-worker-1'),
    ).rejects.toThrow('stop');
    expect(generateWorkerScript.mock.calls[0][0].k3sToken).toBe('agent');
  });
});
