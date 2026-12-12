jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterOrchestrationService } from './cluster-orchestration.service';
import { NodeStatus, NodeType } from '../entities/cluster-node.entity';
import { ClusterType } from '../entities/cluster.entity';
import { BYOS_INSTALL_LOG } from '../utils/byos-install.util';

type Internals = {
  createMasterNode(c: unknown, op: string): Promise<unknown>;
  installByosMaster(
    c: unknown,
    n: unknown,
    cfg: unknown,
    addr: string | undefined,
    op: string,
  ): Promise<unknown>;
  awaitByosInstallFetched(
    c: unknown,
    n: unknown,
    host: string,
    op: string,
  ): Promise<void>;
  finishMaster(c: unknown, n: unknown, op: string): Promise<unknown>;
};

describe('ClusterOrchestrationService — a master on a server the operator owns', () => {
  const CLUSTER = {
    id: 'c1',
    name: 'edge',
    provider: 'byos',
    region: 'byos',
    nodeSize: 'byos',
    clusterType: ClusterType.WORKLOAD,
    k3sTokenEncrypted: 'enc',
    metadata: {
      byos: { host: '203.0.113.10' },
      vnetConfig: { vnetId: 'vnet-flui', subnetId: 'sub-flui' },
    },
  };

  function build(overrides: Record<string, unknown> = {}) {
    const service = Object.create(
      ClusterOrchestrationService.prototype,
    ) as unknown as Internals;
    Object.assign(service, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      sleep: jest.fn().mockResolvedValue(undefined),
      updateOperationProgress: jest.fn().mockResolvedValue(undefined),
      ...overrides,
    });
    return service;
  }

  it('buys nothing: the bootstrap a cloud server gets is kept for the machine to fetch', async () => {
    const node = { id: 'n1', serverName: 'edge-master', metadata: {} };
    const providerFactory = { getProvider: jest.fn() };
    const installByosMaster = jest.fn().mockResolvedValue(node);
    const service = build({
      providerFactory,
      installByosMaster,
      encryptionService: { decrypt: () => 'k3s-token' },
      loadCaKeyPair: jest.fn().mockResolvedValue({ caPublicKey: 'ca-pub' }),
      resolveControlClusterIp: jest.fn().mockResolvedValue('10.0.0.2'),
      topologyOf: () => null,
      ensureNodeRecord: jest.fn().mockResolvedValue(node),
      overlayPlanFor: jest
        .fn()
        .mockResolvedValue({ address: '10.250.0.5', mode: 'mesh', peers: [] }),
      hostFirewallAtBoot: jest.fn().mockResolvedValue(undefined),
    });

    await service.createMasterNode(
      { ...CLUSTER, sharedStorageEnabled: false } as never,
      'op-1',
    );

    expect(providerFactory.getProvider).not.toHaveBeenCalled();
    expect(installByosMaster).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1' }),
      node,
      expect.objectContaining({ k3sToken: 'k3s-token', serverId: 'n1' }),
      '10.250.0.5',
      'op-1',
    );
  });

  it('records the machine at the address it was given and on the network Flui built', async () => {
    const node: Record<string, any> = {
      id: 'n1',
      serverName: 'edge-master',
      nodeType: NodeType.MASTER,
      metadata: {},
    };
    const saved: Array<Record<string, any>> = [];
    const prepare = jest.fn().mockResolvedValue(undefined);
    const finishMaster = jest.fn().mockResolvedValue(node);
    const openNodeInterval = jest.fn().mockResolvedValue(undefined);
    const service = build({
      nodeRepository: {
        save: jest.fn(async (n: Record<string, any>) => {
          saved.push({ ...n });
          return n;
        }),
        findOne: jest.fn().mockResolvedValue(node),
      },
      k3sScriptService: {
        generateMasterScript: jest.fn().mockResolvedValue('#!/bin/bash\n'),
      },
      byosMasterInstall: {
        prepare,
        fetched: jest.fn().mockResolvedValue(true),
      },
      billingIntervals: { openNodeInterval },
      finishMaster,
    });

    await service.installByosMaster(
      CLUSTER,
      node,
      { serverId: 'n1' },
      '10.250.0.5',
      'op-1',
    );

    expect(saved[0]).toMatchObject({
      providerResourceId: '203.0.113.10',
      ipAddress: '203.0.113.10',
      privateIp: '10.250.0.5',
      status: NodeStatus.JOINING,
      subnetId: 'sub-flui',
      hourlyPriceEur: null,
    });
    expect(saved[0].metadata.byos).toEqual({
      host: '203.0.113.10',
      port: 22,
      user: 'root',
    });
    expect(prepare).toHaveBeenCalledWith(node, '#!/bin/bash\n');
    expect(openNodeInterval).toHaveBeenCalledWith(
      expect.objectContaining({ providerResourceId: '203.0.113.10' }),
    );
    expect(finishMaster).toHaveBeenCalledWith(CLUSTER, node, 'op-1');
  });

  it('refuses a cluster that names no machine', async () => {
    const service = build();
    await expect(
      service.installByosMaster(
        { ...CLUSTER, metadata: {} },
        { id: 'n1' },
        {},
        undefined,
        'op-1',
      ),
    ).rejects.toThrow(/names no machine/);
  });

  it('says on the operation that it is waiting for the command, until the server fetches it', async () => {
    const fetched = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const service = build({ byosMasterInstall: { fetched } });
    const progress = (service as unknown as Record<string, jest.Mock>)
      .updateOperationProgress;

    await service.awaitByosInstallFetched(
      CLUSTER,
      { id: 'n1' },
      '203.0.113.10',
      'op-1',
    );

    expect(progress.mock.calls.map((call) => call[3])).toEqual([
      {
        awaitingInstallCommand: true,
        installCommandDeadline: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
      { awaitingInstallCommand: false },
    ]);
    expect(progress.mock.calls[0][2]).toContain(
      'flui cluster install-command edge',
    );
  });

  it('gives up, saying what to do, when nobody runs the command in time', async () => {
    let now = 1_000_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const service = build({
        byosMasterInstall: {
          fetched: jest.fn(async () => {
            now += 10 * 60 * 1000;
            return false;
          }),
        },
      });
      await expect(
        service.awaitByosInstallFetched(
          CLUSTER,
          { id: 'n1' },
          '203.0.113.10',
          'op-1',
        ),
      ).rejects.toThrow(/Nobody ran the install command on 203\.0\.113\.10/);
    } finally {
      clock.mockRestore();
    }
  });

  it('reads the install log the command writes, not the cloud-init one', async () => {
    const tail = jest.fn().mockResolvedValue(undefined);
    const service = build({
      resolveKubeconfigServerIp: jest.fn().mockResolvedValue('10.250.0.5'),
      nodeCredentials: () => async () => ({
        privateKey: 'k',
        certificate: 'c',
      }),
      fetchKubeconfigFromMaster: jest.fn(
        async (
          _ip: string,
          _a: unknown,
          _s: string,
          _w: unknown,
          onTail: () => Promise<void>,
        ) => {
          await onTail();
          return 'apiVersion: v1';
        },
      ),
      tailInstallLog: tail,
      encryptionService: { encrypt: (s: string) => `enc(${s})` },
      clusterRepository: { save: jest.fn() },
      nodeRepository: { save: jest.fn() },
      byosMasterInstall: { forget: jest.fn() },
    });

    await service.finishMaster(
      CLUSTER,
      { id: 'n1', serverName: 'edge-master', ipAddress: '203.0.113.10' },
      'op-1',
    );

    expect(tail).toHaveBeenCalledWith(
      'op-1',
      'c1',
      '203.0.113.10',
      expect.any(Function),
      BYOS_INSTALL_LOG,
    );
  });
});
