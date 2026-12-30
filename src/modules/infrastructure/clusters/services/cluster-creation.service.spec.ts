import { ManagementAddressResolver } from '../../shared/services/management-address.resolver';
import { BadRequestException } from '@nestjs/common';
import { ClusterCreationService } from './cluster-creation.service';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';

describe('ClusterCreationService.createCluster — provider policies', () => {
  function build({
    capabilities,
    observabilityCluster,
    envVnetProvider = CloudProvider.HETZNER,
    controlEgressIps = [],
    sizes = [],
    chosenSubnets,
    ownNetwork,
  }: {
    capabilities: {
      vnetRequired: boolean;
      crossClusterAllowed: boolean;
      firewall?: { backend: string };
      supportsFluiManagedVNet?: boolean;
      vnetTopology?: unknown;
    };
    observabilityCluster?: unknown;
    envVnetProvider?: CloudProvider;
    controlEgressIps?: string[];
    sizes?: { id: string; name: string }[];
    chosenSubnets?: { id: string; vnetId: string; networkZone: string }[];
    ownNetwork?: object;
  }) {
    const clusterRepo = {
      findOne: jest.fn().mockResolvedValue(observabilityCluster ?? null),
      create: jest.fn((x: object) => x),
      save: jest.fn(async (x: object) => ({ id: 'cluster-1', ...x })),
      delete: jest.fn(),
    };
    const operationRepo = {
      create: jest.fn((x: object) => x),
      save: jest.fn(async (x: object) => ({ id: 'op-1', ...x })),
    };
    // The env subnet lives on the CONTROL's provider; the service compares its
    // vnet.provider against the workload's to detect cross-provider creation.
    const envSubnet = {
      id: 'subnet-1',
      vnetId: 'vnet-1',
      ipRange: '10.10.1.0/24',
      vnet: {
        provider: envVnetProvider,
        implementation: 'provider-native',
        name: 'flui-env-vnet',
      },
    };
    const vnetSubnetRepo = {
      findOne: jest.fn().mockResolvedValue(envSubnet),
      // The fallback path, for installations whose control never recorded its
      // own network.
      find: jest.fn(async (opts?: { where?: { vnetId?: string } }) =>
        opts?.where?.vnetId && chosenSubnets ? chosenSubnets : [envSubnet],
      ),
    };
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const encryption = {
      generateK3sToken: jest.fn().mockReturnValue('token'),
      encrypt: jest.fn().mockReturnValue('encrypted'),
    };
    const firewallIntegration = {
      createAndReconcileFirewall: jest.fn().mockResolvedValue('fw-1'),
    };
    const capabilitiesFactory = {
      getCapabilitiesService: jest.fn().mockReturnValue({
        getStaticCapabilities: jest.fn().mockReturnValue({
          firewall: { backend: 'managed-api' },
          ...capabilities,
        }),
      }),
    };
    const firewallReconciliation = {
      resolveControlEgressIps: jest.fn().mockResolvedValue(controlEgressIps),
      openToOwnNetwork: jest.fn(async (_cluster, rules) => rules),
    };
    const byosVNet = {
      ensureClusterVNet: jest.fn().mockResolvedValue({
        vnetId: 'vnet-flui',
        subnetId: 'sub-flui',
        ipRange: '10.250.0.0/24',
        attachedNodes: 0,
        warnings: [],
      }),
    };
    const service = new ClusterCreationService(
      clusterRepo as never,
      operationRepo as never,
      vnetSubnetRepo as never,
      queue as never,
      encryption as never,
      firewallIntegration as never,
      capabilitiesFactory as never,
      firewallReconciliation as never,
      // The real resolver: it is pure, and the gate's decision depends on what
      // it says about the control cluster's reachable address.
      new ManagementAddressResolver(),
      byosVNet as never,
      {
        getProvider: () => ({
          getNodeSizes: jest.fn().mockResolvedValue(sizes),
        }),
      } as never,
      undefined,
      ownNetwork as never,
    );
    return { service, firewallIntegration, byosVNet, clusterRepo, encryption };
  }

  const baseDto = {
    name: 'workload-1',
    provider: CloudProvider.HETZNER,
    region: 'fsn1',
    nodeSize: 'cx22',
    workerCount: 1,
  };

  it('rejects a workload whose provider differs from the control cluster when crossClusterAllowed is false', async () => {
    const { service } = build({
      capabilities: { vnetRequired: true, crossClusterAllowed: false },
      observabilityCluster: { provider: CloudProvider.SCALEWAY },
      envVnetProvider: CloudProvider.SCALEWAY,
    });

    // Policy error wins over VNET_REQUIRED: pointing the user at a missing VNet
    // when cross-provider is banned outright would be a dead end.
    await expect(service.createCluster(baseDto as never)).rejects.toMatchObject(
      {
        response: { code: 'CROSS_PROVIDER_NOT_ALLOWED' },
      },
    );
  });

  it('allows a workload matching the control cluster provider', async () => {
    const { service, firewallIntegration } = build({
      capabilities: { vnetRequired: true, crossClusterAllowed: false },
      observabilityCluster: { provider: CloudProvider.HETZNER },
    });

    await service.createCluster(baseDto as never);

    expect(firewallIntegration.createAndReconcileFirewall).toHaveBeenCalled();
  });

  it('gives a new cluster a token for workers that is not the one that adds servers', async () => {
    const { service, clusterRepo, encryption } = build({
      capabilities: { vnetRequired: true, crossClusterAllowed: false },
      observabilityCluster: { provider: CloudProvider.HETZNER },
    });
    encryption.generateK3sToken
      .mockReturnValueOnce('first')
      .mockReturnValueOnce('second');
    encryption.encrypt.mockImplementation((v: string) => `sealed:${v}`);

    await service.createCluster(baseDto as never);

    expect(clusterRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        k3sTokenEncrypted: 'sealed:first',
        k3sAgentTokenEncrypted: 'sealed:second',
      }),
    );
  });

  it('keeps the size by the name the catalogue gives it, not by the provider id a client sent', async () => {
    const { service, clusterRepo } = build({
      capabilities: { vnetRequired: true, crossClusterAllowed: false },
      observabilityCluster: { provider: CloudProvider.HETZNER },
      sizes: [{ id: '109', name: 'cpx22' }],
    });

    await service.createCluster({ ...baseDto, nodeSize: '109' } as never);

    expect(clusterRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ nodeSize: 'cpx22' }),
    );
  });

  it('builds the network before queuing, on a provider that has none', async () => {
    // Unconditional on such a provider, and before the job is queued: the
    // first node reserves its address while it is being provisioned.
    const { service, byosVNet } = build({
      capabilities: {
        vnetRequired: true,
        crossClusterAllowed: false,
        supportsFluiManagedVNet: true,
      },
      observabilityCluster: { provider: CloudProvider.HETZNER },
    });

    await service.createCluster({
      ...baseDto,
      fluiManagedNetwork: { ipRange: '10.202.0.0/16' },
    } as never);

    expect(byosVNet.ensureClusterVNet).toHaveBeenCalledWith(
      'cluster-1',
      expect.objectContaining({ ipRange: '10.202.0.0/16' }),
    );
  });

  it('leaves the network to the provider that has one', async () => {
    const { service, byosVNet } = build({
      capabilities: {
        vnetRequired: true,
        crossClusterAllowed: false,
        supportsFluiManagedVNet: false,
      },
      observabilityCluster: { provider: CloudProvider.HETZNER },
    });

    await service.createCluster(baseDto as never);

    expect(byosVNet.ensureClusterVNet).not.toHaveBeenCalled();
  });

  it('allows cross-provider when crossClusterAllowed is true (workload brings its own VNet)', async () => {
    const { service, firewallIntegration } = build({
      capabilities: { vnetRequired: true, crossClusterAllowed: true },
      observabilityCluster: { provider: CloudProvider.SCALEWAY },
      envVnetProvider: CloudProvider.SCALEWAY,
    });

    // A cross-provider workload can't join the control's env subnet; it must
    // supply a VNet on its own provider.
    await service.createCluster({
      ...baseDto,
      vnetConfig: { vnetId: 'vnet-h', subnetId: 'subnet-h' },
    } as never);

    expect(firewallIntegration.createAndReconcileFirewall).toHaveBeenCalled();
  });

  describe('on another provider, with no network chosen', () => {
    const away = (make: () => Promise<object>) => {
      const ownNetwork = {
        canBuild: () => true,
        build: jest.fn(make),
        remove: jest.fn().mockResolvedValue(null),
      };
      return {
        ownNetwork,
        ...build({
          capabilities: { vnetRequired: true, crossClusterAllowed: true },
          observabilityCluster: { provider: CloudProvider.SCALEWAY },
          envVnetProvider: CloudProvider.SCALEWAY,
          ownNetwork,
        }),
      };
    };
    const network = async () => ({ vnetId: 'n1', subnetId: 's1' });

    it('has one built for it before anything else', async () => {
      const { service, clusterRepo, firewallIntegration } = away(network);
      await service.createCluster(baseDto as never);
      expect(clusterRepo.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            vnetConfig: { vnetId: 'n1', subnetId: 's1', autoAssignIp: true },
          }),
        }),
      );
      expect(firewallIntegration.createAndReconcileFirewall).toHaveBeenCalled();
    });

    it('is not created when the network is not', async () => {
      const { service, clusterRepo, firewallIntegration } = away(async () => {
        throw new Error('quota reached');
      });
      await expect(service.createCluster(baseDto as never)).rejects.toThrow(
        'The private network of the cluster was not created: quota reached',
      );
      expect(clusterRepo.delete).toHaveBeenCalledWith('cluster-1');
      expect(
        firewallIntegration.createAndReconcileFirewall,
      ).not.toHaveBeenCalled();
    });

    it('gives the network back when the firewall fails', async () => {
      const { service, ownNetwork, firewallIntegration } = away(network);
      firewallIntegration.createAndReconcileFirewall.mockRejectedValue(
        new Error('no'),
      );
      await expect(service.createCluster(baseDto as never)).rejects.toThrow();
      expect(ownNetwork.remove).toHaveBeenCalled();
    });

    it('names the network that could not be given back', async () => {
      const { service, ownNetwork, firewallIntegration } = away(network);
      ownNetwork.remove.mockResolvedValue('shop-network');
      firewallIntegration.createAndReconcileFirewall.mockRejectedValue(
        new Error('no'),
      );
      await expect(service.createCluster(baseDto as never)).rejects.toThrow(
        /no\. The network shop-network is still there/,
      );
    });

    it('keeps the network a person chose', async () => {
      const { service, ownNetwork } = away(network);
      await service.createCluster({
        ...baseDto,
        vnetConfig: { vnetId: 'vnet-h', subnetId: 'subnet-h' },
      } as never);
      expect(ownNetwork.build).not.toHaveBeenCalled();
    });
  });

  describe('a workload cluster on a server the operator owns', () => {
    const ownedCaps = {
      vnetRequired: true,
      crossClusterAllowed: true,
      supportsFluiManagedVNet: true,
      firewall: { backend: 'host-nftables' },
    };
    const byosDto = {
      name: 'edge',
      provider: CloudProvider.BYOS,
      region: 'byos',
      nodeSize: 'byos',
      workerCount: 0,
      metadata: { byos: { host: '203.0.113.10' } },
    };

    it('passes the network check on the network Flui builds for it, under a cloud control', async () => {
      const { service, byosVNet, firewallIntegration, clusterRepo } = build({
        capabilities: ownedCaps,
        observabilityCluster: { provider: CloudProvider.HETZNER },
      });

      await service.createCluster(byosDto as never);

      expect(byosVNet.ensureClusterVNet).toHaveBeenCalled();
      expect(
        firewallIntegration.createAndReconcileFirewall,
      ).not.toHaveBeenCalled();
      expect(clusterRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ sharedStorageEnabled: false }),
      );
    });

    it.each([
      ['without the server', { metadata: {} }, 'BYOS_HOST_REQUIRED'],
      [
        'on an SSH port the API does not reach',
        { metadata: { byos: { host: '203.0.113.10', port: 2222 } } },
        'BYOS_SSH_PORT_UNSUPPORTED',
      ],
      ['with workers to buy', { workerCount: 2 }, 'BYOS_WORKERS_NOT_BOUGHT'],
    ])('refuses it %s, before creating anything', async (_l, patch, code) => {
      const { service, clusterRepo } = build({
        capabilities: ownedCaps,
        observabilityCluster: { provider: CloudProvider.HETZNER },
      });
      await expect(
        service.createCluster({ ...byosDto, ...patch } as never),
      ).rejects.toMatchObject({ response: { code } });
      expect(clusterRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('a network chosen for a cross-provider workload must reach its region', () => {
    const scalewayTopology = {
      scope: 'regional',
      zones: [
        { id: 'fr-par', displayName: 'Paris', coveredRegions: ['fr-par'] },
        { id: 'nl-ams', displayName: 'Amsterdam', coveredRegions: ['nl-ams'] },
      ],
    };
    const amsterdam = {
      ...baseDto,
      provider: CloudProvider.SCALEWAY,
      region: 'nl-ams',
      vnetConfig: { vnetId: 'vnet-s', subnetId: 'subnet-s' },
    };
    const setup = (networkZone: string) =>
      build({
        capabilities: {
          vnetRequired: true,
          crossClusterAllowed: true,
          vnetTopology: scalewayTopology,
        },
        observabilityCluster: { provider: CloudProvider.HETZNER },
        envVnetProvider: CloudProvider.HETZNER,
        chosenSubnets: [{ id: 'subnet-s', vnetId: 'vnet-s', networkZone }],
      });

    it('refuses a Paris network for an Amsterdam cluster before creating anything', async () => {
      const { service, firewallIntegration, clusterRepo } = setup('fr-par');

      await expect(service.createCluster(amsterdam as never)).rejects.toThrow(
        /does not reach region 'nl-ams'/,
      );
      expect(clusterRepo.save).not.toHaveBeenCalled();
      expect(
        firewallIntegration.createAndReconcileFirewall,
      ).not.toHaveBeenCalled();
    });

    it('accepts a network in the cluster’s own region', async () => {
      const { service, firewallIntegration } = setup('nl-ams');

      await service.createCluster(amsterdam as never);

      expect(firewallIntegration.createAndReconcileFirewall).toHaveBeenCalled();
    });
  });

  it('rejects with BadRequestException', async () => {
    const { service } = build({
      capabilities: { vnetRequired: true, crossClusterAllowed: false },
      observabilityCluster: { provider: CloudProvider.SCALEWAY },
      envVnetProvider: CloudProvider.SCALEWAY,
    });

    await expect(service.createCluster(baseDto as never)).rejects.toThrow(
      BadRequestException,
    );
  });

  // Regression: the dashboard sends only the operator's IP for :22, but flui-api
  // SSHes into the master seconds later to fetch the kubeconfig. Without the
  // control's own address on the allowlist the install hangs until it times out.
  it('adds the control plane to the workload SSH allowlist without dropping the operator', async () => {
    const { service, firewallIntegration } = build({
      capabilities: { vnetRequired: false, crossClusterAllowed: true },
      controlEgressIps: ['62.238.51.202'],
    });

    await service.createCluster({
      ...baseDto,
      firewallRules: [
        {
          description: 'SSH Access',
          direction: 'in',
          protocol: 'tcp',
          port: '22',
          sourceIps: ['95.246.69.217/32'],
        },
      ],
    } as never);

    const [, rules] =
      firewallIntegration.createAndReconcileFirewall.mock.calls[0];
    const ssh = rules.find(
      (r: { port: string; direction: string }) =>
        r.port === '22' && r.direction === 'in',
    );
    expect(ssh.sourceIps).toEqual(['95.246.69.217/32', '62.238.51.202/32']);
    expect(ssh.sourceIps).not.toContain('0.0.0.0/0');
  });

  // `flui cluster create` sends no rules, and a managed-API firewall created
  // with none drops every inbound packet, so the node could never be reached
  // to fetch its kubeconfig.
  it('gives a cluster created without rules the workload defaults, SSH from the control', async () => {
    const { service, firewallIntegration } = build({
      capabilities: { vnetRequired: false, crossClusterAllowed: true },
      controlEgressIps: ['49.13.132.151', '178.105.168.161'],
    });

    await service.createCluster({ ...baseDto } as never);

    const [, rules] =
      firewallIntegration.createAndReconcileFirewall.mock.calls[0];
    const inbound = (port: string) =>
      rules.find(
        (r: { port: string; direction: string }) =>
          r.port === port && r.direction === 'in',
      );
    expect(inbound('22').sourceIps).toEqual([
      '49.13.132.151/32',
      '178.105.168.161/32',
    ]);
    expect(inbound('80')).toBeDefined();
    expect(inbound('443')).toBeDefined();
  });

  // host-nftables (OVH, BYOS) applies the firewall over SSH to a real node —
  // there is nothing to SSH into yet at this point, so reconciling here would
  // always fail with "no reachable SSH endpoint". The rules are computed and
  // stashed on the operation for the queue processor to apply once the
  // master node exists (see cluster-queue.processor.ts).
  it('defers firewall reconciliation for host-nftables providers instead of calling it before any node exists', async () => {
    const { service, firewallIntegration } = build({
      capabilities: {
        vnetRequired: false,
        crossClusterAllowed: false,
        firewall: { backend: 'host-nftables' },
      },
      observabilityCluster: { provider: CloudProvider.OVH },
      envVnetProvider: CloudProvider.OVH,
    });

    const operation = await service.createCluster({
      ...baseDto,
      provider: CloudProvider.OVH,
    } as never);

    expect(
      firewallIntegration.createAndReconcileFirewall,
    ).not.toHaveBeenCalled();
    expect(
      (operation as unknown as { metadata: { providerFirewallId: unknown } })
        .metadata.providerFirewallId,
    ).toBeNull();
    expect(
      (
        operation as unknown as {
          metadata: { desiredFirewallRules: unknown[] };
        }
      ).metadata.desiredFirewallRules,
    ).toBeDefined();
  });

  describe('the cross-provider gate is about the path, not the provider', () => {
    afterEach(() => {
      process.env.FLUI_WG_ENABLED = 'false';
    });

    const control = (masterIpAddress: string | null) => ({
      id: 'ctl',
      clusterType: 'control',
      provider: CloudProvider.HETZNER,
      masterIpAddress,
      metadata: {},
    });

    const dto = {
      name: 'edge',
      provider: CloudProvider.OVH,
      region: 'gra11',
      nodeSize: 'b3-8',
      vnetConfig: { vnetId: 'v1', subnetId: 's1' },
    };

    const setup = (masterIpAddress: string | null) =>
      build({
        capabilities: { vnetRequired: false, crossClusterAllowed: false },
        observabilityCluster: control(masterIpAddress),
        envVnetProvider: CloudProvider.HETZNER,
      });

    it('refuses when no private path exists', async () => {
      process.env.FLUI_WG_ENABLED = 'false';
      const { service } = setup('1.2.3.4');
      await expect(service.createCluster(dto as never)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('allows it once the overlay can bridge the two', async () => {
      process.env.FLUI_WG_ENABLED = 'true';
      const { service } = setup('1.2.3.4');
      await expect(service.createCluster(dto as never)).resolves.toBeDefined();
    });

    it('still refuses when the control has no address members could dial', async () => {
      // Members dial out; a control nobody can reach bridges nothing, and
      // saying yes would create a cluster that can never be managed.
      process.env.FLUI_WG_ENABLED = 'true';
      const { service } = setup(null);
      await expect(service.createCluster(dto as never)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('says the same before anything is created, with the reason', async () => {
      process.env.FLUI_WG_ENABLED = 'false';
      const { service } = setup('1.2.3.4');
      const verdict = await service.workloadProviderVerdict(CloudProvider.OVH);
      expect(verdict).toMatchObject({
        provider: CloudProvider.OVH,
        allowed: false,
        controlProvider: CloudProvider.HETZNER,
        overlayEnabled: false,
      });
      expect(verdict.reason).toContain('no private path');
    });

    it('names the network a cluster on the control’s provider joins, and none for another provider', async () => {
      const { service } = setup('1.2.3.4');
      await expect(
        service.workloadProviderVerdict(CloudProvider.HETZNER),
      ).resolves.toMatchObject({
        environmentNetwork: { name: 'flui-env-vnet', ipRange: '10.10.1.0/24' },
      });
      await expect(
        service.workloadProviderVerdict(CloudProvider.OVH),
      ).resolves.toMatchObject({ environmentNetwork: null });
    });

    it('answers yes for the control cluster’s own provider and once the overlay bridges', async () => {
      const { service } = setup('1.2.3.4');
      await expect(
        service.workloadProviderVerdict(CloudProvider.HETZNER),
      ).resolves.toMatchObject({ allowed: true, reason: null });
      process.env.FLUI_WG_ENABLED = 'true';
      await expect(
        service.workloadProviderVerdict(CloudProvider.OVH),
      ).resolves.toMatchObject({ allowed: true, overlayEnabled: true });
    });

    it('refuses a provider Flui does not buy from even when the overlay bridges, naming the manual path', async () => {
      process.env.FLUI_WG_ENABLED = 'true';
      const { service } = setup('1.2.3.4');
      const verdict = await service.workloadProviderVerdict(
        CloudProvider.CONTABO,
      );
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toContain('--provider byos --host <address>');
      await expect(
        service.workloadProviderVerdict(CloudProvider.BYOS),
      ).resolves.toMatchObject({ allowed: true });
    });
  });
});

describe('ClusterCreationService — which subnet means "this environment"', () => {
  const subnet = (over: Record<string, unknown> = {}) => ({
    id: 'sub-old',
    vnetId: 'vnet-old',
    ipRange: '10.10.1.0/24',
    vnet: {
      provider: CloudProvider.HETZNER,
      implementation: 'provider-native',
    },
    ...over,
  });

  const service = (clusterRepo: any, subnetRepo: any) =>
    new ClusterCreationService(
      clusterRepo,
      { create: (x: any) => x, save: async (x: any) => x } as any,
      subnetRepo,
      { add: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('takes the network the control cluster records', async () => {
    const declared = subnet({ id: 'sub-control' });
    const svc = service(
      {
        findOne: jest.fn().mockResolvedValue({
          metadata: { vnetConfig: { subnetId: 'sub-control' } },
        }),
      },
      {
        findOne: jest.fn().mockResolvedValue(declared),
        find: jest.fn().mockResolvedValue([subnet()]),
      },
    );

    expect(await (svc as any).environmentSubnet()).toBe(declared);
  });

  it('never mistakes a Flui-built network for the environment one', async () => {
    // Those belong to a single cluster by construction: attaching the next
    // cluster to one would put it on a network built for somebody else.
    const fluiBuilt = subnet({
      id: 'sub-flui',
      vnet: { provider: CloudProvider.BYOS, implementation: 'wireguard' },
    });
    const providerBuilt = subnet({ id: 'sub-provider' });
    const svc = service(
      { findOne: jest.fn().mockResolvedValue(null) },
      {
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn().mockResolvedValue([fluiBuilt, providerBuilt]),
      },
    );

    expect(await (svc as any).environmentSubnet()).toBe(providerBuilt);
  });

  it('answers nothing when there is no provider-built network at all', async () => {
    const svc = service(
      { findOne: jest.fn().mockResolvedValue(null) },
      { findOne: jest.fn(), find: jest.fn().mockResolvedValue([]) },
    );
    expect(await (svc as any).environmentSubnet()).toBeNull();
  });
});
