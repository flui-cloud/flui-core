// Pulled in transitively and ship ESM that jest won't parse; unused on these paths.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterOrchestrationService } from './cluster-orchestration.service';

/**
 * The queue re-runs createMasterNode from the top on thrown errors AND on stalled
 * jobs, so anything it mints instead of deriving breaks the second run.
 */
describe('ClusterOrchestrationService — retry safety', () => {
  const CLUSTER = { id: 'cluster-1', name: 'workload-1', provider: 'hetzner' };

  function build(overrides: Record<string, unknown> = {}) {
    const service = Object.create(
      ClusterOrchestrationService.prototype,
    ) as ClusterOrchestrationService;
    Object.assign(service, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      sleep: jest.fn().mockResolvedValue(undefined),
      ...overrides,
    });
    return service;
  }

  describe('ensureBootstrapKey', () => {
    const call = (service: ClusterOrchestrationService, cluster: unknown) =>
      (
        service as unknown as {
          ensureBootstrapKey: (c: unknown, n: string) => Promise<unknown>;
        }
      ).ensureBootstrapKey(cluster, 'master');

    // The bug: cloud-init ran once at first boot, so retry 2 authenticated with a
    // key the node had never seen and died on "Permission denied (publickey)".
    it('reuses the recorded key instead of minting a second one', async () => {
      const accessService = {
        getBootstrapKeyMaterialForCluster: jest.fn().mockResolvedValue({
          id: 'key-1',
          publicKey: 'ssh-ed25519 AAAA-existing',
          privateKey: 'PRIV-existing',
        }),
        createSSHKey: jest.fn(),
      };
      const keyGenerator = { generateKeyPair: jest.fn() };
      const service = build({ accessService, keyGenerator });

      const result = await call(service, CLUSTER);

      expect(keyGenerator.generateKeyPair).not.toHaveBeenCalled();
      expect(accessService.createSSHKey).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: 'key-1',
        publicKey: 'ssh-ed25519 AAAA-existing',
        privateKey: 'PRIV-existing',
      });
    });

    it('mints and records one when the cluster has none', async () => {
      const accessService = {
        getBootstrapKeyMaterialForCluster: jest.fn().mockResolvedValue(null),
        createSSHKey: jest.fn().mockResolvedValue({ id: 'key-new' }),
      };
      const keyGenerator = {
        generateKeyPair: jest.fn().mockResolvedValue({
          publicKey: 'ssh-ed25519 AAAA-new',
          privateKey: 'PRIV-new',
          fingerprint: 'fp',
        }),
      };
      const clusterRepository = { update: jest.fn() };
      const service = build({
        accessService,
        keyGenerator,
        clusterRepository,
        logBootstrapKeyFingerprint: jest.fn(),
      });

      const cluster = { ...CLUSTER };
      const result = await call(service, cluster);

      // Recorded, or the next retry can't find it.
      expect(clusterRepository.update).toHaveBeenCalledWith('cluster-1', {
        bootstrapKeyId: 'key-new',
      });
      expect(cluster).toMatchObject({ bootstrapKeyId: 'key-new' });
      expect(result).toMatchObject({ id: 'key-new', privateKey: 'PRIV-new' });
    });

    it('names each new key apart, so a provider holding an older one does not refuse it', async () => {
      const accessService = {
        getBootstrapKeyMaterialForCluster: jest.fn().mockResolvedValue(null),
        createSSHKey: jest.fn().mockResolvedValue({ id: 'key-new' }),
      };
      const keyGenerator = {
        generateKeyPair: jest.fn().mockResolvedValue({
          publicKey: 'ssh-ed25519 AAAA-new',
          privateKey: 'PRIV-new',
          fingerprint: 'fp',
        }),
      };
      const service = build({
        accessService,
        keyGenerator,
        clusterRepository: { update: jest.fn() },
        logBootstrapKeyFingerprint: jest.fn(),
      });

      await call(service, { ...CLUSTER });

      const { name } = accessService.createSSHKey.mock.calls[0][0];
      expect(name).toMatch(/^flui-bootstrap-cluster-workload-1-[0-9a-z]+$/);
    });
  });

  describe('waitForNodeReady', () => {
    type Wait = (
      c: unknown,
      name: string,
      timeoutMs?: number,
      intervalMs?: number,
      onTick?: () => Promise<void>,
    ) => Promise<void>;
    const call = (
      service: ClusterOrchestrationService,
      ...args: Parameters<Wait>
    ) =>
      (service as unknown as { waitForNodeReady: Wait }).waitForNodeReady(
        ...args,
      );

    function withNode(readings: Array<'missing' | 'NotReady' | 'Ready'>) {
      const readNode = jest.fn();
      for (const reading of readings) {
        if (reading === 'missing') {
          readNode.mockRejectedValueOnce(
            Object.assign(new Error('nf'), { code: 404 }),
          );
        } else {
          readNode.mockResolvedValueOnce({
            status: {
              conditions: [
                {
                  type: 'Ready',
                  status: reading === 'Ready' ? 'True' : 'False',
                },
              ],
            },
          });
        }
      }
      return build({
        encryptionService: { decrypt: () => 'kubeconfig' },
        kubernetesService: { getKubeClient: () => ({ coreApi: { readNode } }) },
      });
    }

    it("pulls the joining node's log on every wait, so it can be followed while it boots", async () => {
      const service = withNode(['missing', 'NotReady', 'Ready']);
      const onTick = jest.fn().mockResolvedValue(undefined);

      await call(
        service,
        { ...CLUSTER, kubeconfigEncrypted: 'x' },
        'w-1',
        60_000,
        0,
        onTick,
      );

      expect(onTick).toHaveBeenCalledTimes(2);
    });

    it('pulls it once more on the way out of a timeout — the last lines are the ones that explain it', async () => {
      const service = withNode([]);
      const onTick = jest.fn().mockResolvedValue(undefined);

      await expect(
        call(
          service,
          { ...CLUSTER, kubeconfigEncrypted: 'x' },
          'w-1',
          0,
          0,
          onTick,
        ),
      ).rejects.toThrow('did not become Ready');
      expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('hands back the labels of the node that joined', async () => {
      const readNode = jest.fn().mockResolvedValue({
        metadata: {
          labels: { 'node-role.kubernetes.io/control-plane': 'true' },
        },
        status: { conditions: [{ type: 'Ready', status: 'True' }] },
      });
      const service = build({
        encryptionService: { decrypt: () => 'kubeconfig' },
        kubernetesService: { getKubeClient: () => ({ coreApi: { readNode } }) },
      });

      await expect(
        call(service, { ...CLUSTER, kubeconfigEncrypted: 'x' }, 'w-1', 1000, 0),
      ).resolves.toEqual({ 'node-role.kubernetes.io/control-plane': 'true' });
    });
  });

  describe('labelsOnceServer', () => {
    type Labels = (
      c: unknown,
      name: string,
      role: 'server' | 'agent',
      labels: Record<string, string> | undefined,
    ) => Promise<Record<string, string> | undefined>;
    const call = (
      service: ClusterOrchestrationService,
      ...args: Parameters<Labels>
    ) =>
      (service as unknown as { labelsOnceServer: Labels }).labelsOnceServer(
        ...args,
      );
    const plane = { 'node-role.kubernetes.io/control-plane': 'true' };

    it('waits for the label K3s adds to a server shortly after it turns Ready', async () => {
      const waitForNodeReady = jest
        .fn()
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(plane);
      const service = build({ waitForNodeReady });

      await expect(
        call(
          service,
          { ...CLUSTER, kubeconfigEncrypted: 'x' },
          'w-1',
          'server',
          {},
        ),
      ).resolves.toEqual(plane);
      expect(waitForNodeReady).toHaveBeenCalledTimes(2);
    });

    it('does not wait for an agent or a server already labelled', async () => {
      const waitForNodeReady = jest.fn();
      const service = build({ waitForNodeReady });

      await call(
        service,
        { ...CLUSTER, kubeconfigEncrypted: 'x' },
        'a',
        'agent',
        {},
      );
      await call(
        service,
        { ...CLUSTER, kubeconfigEncrypted: 'x' },
        's',
        'server',
        plane,
      );
      expect(waitForNodeReady).not.toHaveBeenCalled();
    });
  });

  describe('refuseUnlessServer', () => {
    type Refuse = (
      node: unknown,
      k3sRole: 'server' | 'agent',
      labels: Record<string, string> | undefined,
    ) => Promise<void>;
    const call = (
      service: ClusterOrchestrationService,
      ...args: Parameters<Refuse>
    ) =>
      (service as unknown as { refuseUnlessServer: Refuse }).refuseUnlessServer(
        ...args,
      );

    it('fails a server that joined as an agent and leaves it an ordinary worker', async () => {
      const save = jest.fn();
      const service = build({ nodeRepository: { save } });
      const node = {
        serverName: 'wl-worker-2',
        status: 'provisioning',
        metadata: { workerIndex: 2, haRole: 'server' },
      };

      await expect(call(service, node, 'server', {})).rejects.toThrow(
        'wl-worker-2 joined as an ordinary worker',
      );
      expect(node.status).toBe('error');
      expect(node.metadata).not.toHaveProperty('haRole');
      expect(node.metadata).toMatchObject({ workerIndex: 2 });
      expect(save).toHaveBeenCalledWith(node);
    });

    it('lets a real server and every agent through', async () => {
      const save = jest.fn();
      const service = build({ nodeRepository: { save } });
      const plane = { 'node-role.kubernetes.io/control-plane': 'true' };

      await call(service, { serverName: 's', metadata: {} }, 'server', plane);
      await call(service, { serverName: 'a', metadata: {} }, 'agent', {});
      expect(save).not.toHaveBeenCalled();
    });
  });

  describe('fetchKubeconfigFromMaster', () => {
    const access = async () => ({
      privateKey: 'EPHEMERAL',
      certificate: 'CERT',
    });
    const call = (service: ClusterOrchestrationService) =>
      (
        service as unknown as {
          fetchKubeconfigFromMaster: (
            ip: string,
            access: () => Promise<unknown>,
            serverIp: string,
          ) => Promise<string>;
        }
      ).fetchKubeconfigFromMaster('10.0.0.1', access, '10.0.0.1');

    it('reaches the master with a certificate, not a plain key', async () => {
      const execCommand = jest
        .fn()
        .mockResolvedValue('apiVersion: v1\nserver: https://127.0.0.1:6443');
      const service = build({ nativeSsh: { execCommand } });

      await call(service);

      expect(execCommand).toHaveBeenCalledWith(
        '10.0.0.1',
        'root',
        'EPHEMERAL',
        'cat /etc/rancher/k3s/k3s.yaml',
        20000,
        { certificate: 'CERT' },
      );
    });

    it('keeps polling while k3s has not written the file yet', async () => {
      const execCommand = jest
        .fn()
        .mockRejectedValueOnce(
          new Error(
            'cat: /etc/rancher/k3s/k3s.yaml: No such file or directory',
          ),
        )
        .mockRejectedValueOnce(new Error('No such file or directory'))
        .mockResolvedValue('apiVersion: v1\nserver: https://127.0.0.1:6443');
      const service = build({ nativeSsh: { execCommand } });

      const kubeconfig = await call(service);

      expect(execCommand).toHaveBeenCalledTimes(3);
      expect(kubeconfig).toContain('https://10.0.0.1:6443');
    });

    /** A virtual clock driven by the injected sleep, so the grace period below
     *  is measured without the test waiting out three real minutes. */
    const withClock = () => {
      let now = 1_000_000;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const sleep = jest.fn().mockImplementation(async () => {
        now += 15_000;
      });
      return { sleep, restore: () => spy.mockRestore() };
    };

    it('waits out an early refusal — the boot script may not trust the CA yet', async () => {
      // sshd answers before cloud-init reaches the line that trusts Flui's CA,
      // so the first refusal means "too early", not "untrusted".
      const { sleep, restore } = withClock();
      const execCommand = jest
        .fn()
        .mockRejectedValueOnce(
          new Error(
            'SSH exec failed (code 255): Permission denied (publickey).',
          ),
        )
        .mockResolvedValue('apiVersion: v1\nserver: https://127.0.0.1:6443');
      const service = build({ nativeSsh: { execCommand }, sleep });

      try {
        await expect(call(service)).resolves.toContain('https://10.0.0.1:6443');
        expect(execCommand).toHaveBeenCalledTimes(2);
      } finally {
        restore();
      }
    });

    it('gives up once the refusal outlasts the grace period', async () => {
      const { sleep, restore } = withClock();
      const execCommand = jest
        .fn()
        .mockRejectedValue(
          new Error(
            'SSH exec failed (code 255): Permission denied (publickey).',
          ),
        );
      const service = build({ nativeSsh: { execCommand }, sleep });

      try {
        await expect(call(service)).rejects.toThrow(
          /does not trust Flui's SSH CA/,
        );
        // Bounded: it must not burn the whole 15-minute deadline on a node that
        // will never accept the certificate.
        expect(execCommand.mock.calls.length).toBeLessThan(15);
      } finally {
        restore();
      }
    });

    it('rejects a truncated kubeconfig rather than persisting it', async () => {
      const execCommand = jest
        .fn()
        .mockResolvedValueOnce('')
        .mockResolvedValue('apiVersion: v1');
      const service = build({ nativeSsh: { execCommand } });

      await expect(call(service)).resolves.toContain('apiVersion');
      expect(execCommand).toHaveBeenCalledTimes(2);
    });
  });
});

describe('ClusterOrchestrationService — adopting an unrecorded network', () => {
  const subnets = [
    {
      id: 'sub-a',
      vnetId: 'vnet-a',
      ipRange: '10.60.1.0/24',
      vnet: { provider: 'hetzner' },
    },
    {
      id: 'sub-b',
      vnetId: 'vnet-b',
      ipRange: '10.70.0.0/16',
      vnet: { provider: 'scaleway' },
    },
  ];

  const build = (over: Record<string, unknown> = {}) => {
    const clusterRepository = { update: jest.fn().mockResolvedValue({}) };
    const service = Object.create(
      ClusterOrchestrationService.prototype,
    ) as ClusterOrchestrationService;
    Object.assign(service, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      clusterRepository,
      vnetSubnetRepository: { find: jest.fn().mockResolvedValue(subnets) },
      ...over,
    });
    return { service, clusterRepository };
  };

  const adopt = (
    service: ClusterOrchestrationService,
    cluster: any,
    ip: string,
  ) =>
    (
      service as unknown as {
        adoptVNetFromAddress: (c: unknown, ip: string) => Promise<void>;
      }
    ).adoptVNetFromAddress(cluster, ip);

  it('records the subnet that actually contains the address', async () => {
    const { service, clusterRepository } = build();
    const cluster: any = { id: 'c1', name: 'w1', metadata: {} };

    await adopt(service, cluster, '10.60.1.1');

    expect(cluster.metadata.vnetConfig).toMatchObject({
      vnetId: 'vnet-a',
      subnetId: 'sub-a',
    });
    expect(clusterRepository.update).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ metadata: cluster.metadata }),
    );
  });

  it('records nothing when no known network contains it', async () => {
    const { service, clusterRepository } = build();
    const cluster: any = { id: 'c1', name: 'w1', metadata: {} };

    await adopt(service, cluster, '192.168.5.9');

    expect(cluster.metadata.vnetConfig).toBeUndefined();
    expect(clusterRepository.update).not.toHaveBeenCalled();
  });

  it('never fails a cluster creation over it', async () => {
    // A cluster with an unrecorded network is the state being improved on, not
    // one worth refusing to create.
    const { service } = build({
      vnetSubnetRepository: {
        find: jest.fn().mockRejectedValue(new Error('db gone')),
      },
    });
    await expect(
      adopt(service, { id: 'c1', name: 'w1', metadata: {} }, '10.60.1.1'),
    ).resolves.toBeUndefined();
  });
});
