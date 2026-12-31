import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CrossProviderFirewallService } from './cross-provider-firewall.service';
import { ManagementAddressResolver } from '../../shared/services/management-address.resolver';
import { WireGuardPeerService } from '../../networking/services/wireguard-peer.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { FirewallDesiredStateService } from './firewall-desired-state.service';
import { FirewallReconciliationService } from './firewall-reconciliation.service';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
} from '../../clusters/entities/cluster.entity';
import { ClusterFirewallEntity } from '../entities/cluster-firewall.entity';
import { FirewallRuleDto } from '../../../providers/dto/firewall.dto';
import { WireGuardLinkEntity } from '../../networking/entities/wireguard-link.entity';

const BASE_RULES: FirewallRuleDto[] = [
  {
    description: 'SSH',
    direction: 'in',
    protocol: 'tcp',
    port: '22',
    sourceIps: ['0.0.0.0/0'],
  },
  {
    description: 'HTTP',
    direction: 'in',
    protocol: 'tcp',
    port: '80',
    sourceIps: ['0.0.0.0/0'],
  },
  {
    description: 'HTTPS',
    direction: 'in',
    protocol: 'tcp',
    port: '443',
    sourceIps: ['0.0.0.0/0'],
  },
];

const SHARED_VNET = { vnetConfig: { vnetId: 'v1', subnetId: 's1' } };

function cluster(over: Partial<ClusterEntity>): ClusterEntity {
  return {
    id: 'c',
    provider: 'hetzner',
    status: ClusterStatus.READY,
    clusterType: ClusterType.WORKLOAD,
    nodes: [],
    metadata: SHARED_VNET,
    ...over,
  } as ClusterEntity;
}

function firewall(id: string, c: ClusterEntity): ClusterFirewallEntity {
  return {
    id,
    clusterId: c.id,
    cluster: c,
    desiredRules: [...BASE_RULES],
  } as ClusterFirewallEntity;
}

const control = () =>
  cluster({
    id: 'ctl',
    provider: 'hetzner',
    clusterType: ClusterType.CONTROL,
    masterIpAddress: '5.6.7.8',
    masterPrivateIp: '10.0.1.1',
  });

const peerOf = (rules: FirewallRuleDto[]) =>
  rules.filter((r) => r.description?.startsWith('flui:xprovider:'));

describe('CrossProviderFirewallService', () => {
  let service: CrossProviderFirewallService;
  let wgLivePeers: jest.Mock;
  let remember: jest.Mock;
  let memberClusters: ClusterEntity[];
  let wgNodeOverlay: jest.Mock;
  let wgControlPeer: jest.Mock;
  let list: jest.Mock;
  let apply: jest.Mock;
  let clusterFind: jest.Mock;
  let linkRows: any[];

  beforeEach(async () => {
    linkRows = [];
    list = jest.fn();
    apply = jest.fn().mockResolvedValue({});
    // The control is resolved from the cluster repository (a BYOS control owns
    // no firewall). Default: derive control-type clusters from the same
    // firewall fixtures; tests for firewall-less controls override this.
    memberClusters = [];
    clusterFind = jest.fn(async (opts?: { where?: unknown }) => {
      const types = (opts?.where as { clusterType?: { value?: unknown } })
        ?.clusterType?.value;
      const controlLookup =
        Array.isArray(types) && types.includes(ClusterType.CONTROL);
      if (opts?.where && !controlLookup) return memberClusters;
      const fws: ClusterFirewallEntity[] = (await list()) ?? [];
      return fws
        .map((f) => f.cluster)
        .filter(
          (c): c is ClusterEntity =>
            !!c &&
            (c.clusterType === ClusterType.CONTROL ||
              c.clusterType === ClusterType.OBSERVABILITY),
        );
    });
    remember = jest.fn();
    wgLivePeers = jest.fn().mockResolvedValue([]);
    wgNodeOverlay = jest.fn().mockResolvedValue(undefined);
    wgControlPeer = jest.fn().mockResolvedValue(null);
    const mod = await Test.createTestingModule({
      providers: [
        CrossProviderFirewallService,
        {
          provide: FirewallDesiredStateService,
          useValue: { listFirewalls: list, rememberSuspendedSsh: remember },
        },
        {
          provide: FirewallReconciliationService,
          useValue: { updateAndApplyRules: apply },
        },
        {
          provide: getRepositoryToken(ClusterEntity),
          useValue: { find: clusterFind },
        },
        // The real resolver, not a mock: it is pure, and mocking it would hide
        // exactly the drift between kubeconfig endpoint and firewall rule that
        // it exists to prevent.
        ManagementAddressResolver,
        {
          provide: WireGuardPeerService,
          useValue: {
            livePeers: wgLivePeers,
            nodeOverlayFor: wgNodeOverlay,
            controlPeer: wgControlPeer,
          },
        },
        {
          provide: EncryptionService,
          useValue: { decrypt: (v: string) => v.replace(/^enc:/, '') },
        },
        {
          provide: getRepositoryToken(WireGuardLinkEntity),
          useValue: {
            find: jest.fn(async ({ where }: any) =>
              linkRows.filter((r) =>
                Object.entries(where).every(([k, v]) => r[k] === v),
              ),
            ),
          },
        },
      ],
    }).compile();
    service = mod.get(CrossProviderFirewallService);
    delete process.env.FLUI_OBS_INGEST_NODEPORTS;
    delete process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC;
    process.env.FLUI_WG_ENABLED = 'false';
    delete process.env.FLUI_WG_PORT;
  });

  const rulesFor = (fwId: string): FirewallRuleDto[] => {
    const call = apply.mock.calls.find((c) => c[0] === fwId);
    return call ? call[1] : [];
  };

  it('does nothing when there is no control cluster', async () => {
    const w = cluster({ id: 'w', clusterType: ClusterType.WORKLOAD });
    list.mockResolvedValue([firewall('fw-w', w)]);
    await service.reconcileAllPeers();
    expect(apply).not.toHaveBeenCalled();
  });

  // flui-api can run on the control's worker, and a 6443 rule naming only
  // the master leaves the API unable to reach the workload.
  it('admits every control node on 6443, since the API can run on any of them', async () => {
    const workload = cluster({
      id: 'w',
      provider: 'byos',
      clusterType: ClusterType.WORKLOAD,
      nodes: [{ ipAddress: '1.2.3.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', {
        ...control(),
        nodes: [{ ipAddress: '5.6.7.8' }, { ipAddress: '9.9.9.9' }] as any,
      } as ClusterEntity),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    const api = peerOf(rulesFor('fw-w')).find(
      (r) => r.description === 'flui:xprovider:apiserver',
    );
    expect(api?.sourceIps).toEqual(['5.6.7.8/32', '9.9.9.9/32']);
  });

  it('adds a 6443→master public IP rule on a cross-provider workload, preserving base rules', async () => {
    const workload = cluster({
      id: 'w',
      provider: 'byos',
      clusterType: ClusterType.WORKLOAD,
      nodes: [{ ipAddress: '1.2.3.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    const wr = rulesFor('fw-w');
    expect(wr).toEqual(expect.arrayContaining(BASE_RULES));
    expect(peerOf(wr)).toEqual([
      {
        description: 'flui:xprovider:apiserver',
        direction: 'in',
        protocol: 'tcp',
        port: '6443',
        sourceIps: ['5.6.7.8/32'],
      },
    ]);
  });

  it('opens 6443 of one new cluster at once, and touches no other firewall', async () => {
    const workload = cluster({
      id: 'w',
      provider: 'proxmox',
      clusterType: ClusterType.WORKLOAD,
      nodes: [{ ipAddress: '1.2.3.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', workload),
    ]);

    await service.admitControl('w');

    expect(peerOf(rulesFor('fw-w')).map((r) => r.port)).toEqual(['6443']);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('does NOT open the unauthenticated obs ingest ports by default (vnet-only)', async () => {
    const workload = cluster({
      id: 'w',
      provider: 'byos',
      nodes: [{ ipAddress: '1.1.1.1' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    expect(peerOf(rulesFor('fw-ctl'))).toEqual([]); // gated off
  });

  it('opens the control ingest ports to every cross-provider workload node IP when explicitly enabled', async () => {
    process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC = 'true';
    const w1 = cluster({
      id: 'w1',
      provider: 'byos',
      nodes: [{ ipAddress: '1.1.1.1' }, { ipAddress: '2.2.2.2' }] as any,
    });
    const w2 = cluster({
      id: 'w2',
      provider: 'byos',
      nodes: [{ ipAddress: '3.3.3.3' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w1', w1),
      firewall('fw-w2', w2),
    ]);

    await service.reconcileAllPeers();

    // Both ingests: logs on 30100 and metrics on 30428. Naming only one admits
    // half the telemetry and drops the rest without a word.
    expect(peerOf(rulesFor('fw-ctl'))).toEqual([
      {
        description: 'flui:xprovider:obs-ingest-30100',
        direction: 'in',
        protocol: 'tcp',
        port: '30100',
        sourceIps: ['1.1.1.1/32', '2.2.2.2/32', '3.3.3.3/32'],
      },
      {
        description: 'flui:xprovider:obs-ingest-30428',
        direction: 'in',
        protocol: 'tcp',
        port: '30428',
        sourceIps: ['1.1.1.1/32', '2.2.2.2/32', '3.3.3.3/32'],
      },
    ]);
  });

  it('drops out-of-range / non-numeric ingest ports (a typo must never open an arbitrary port)', async () => {
    process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC = 'true';
    process.env.FLUI_OBS_INGEST_NODEPORTS = '30100,22,6443,3o428,30428';
    const workload = cluster({
      id: 'w',
      provider: 'byos',
      nodes: [{ ipAddress: '1.1.1.1' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    const ports = peerOf(rulesFor('fw-ctl')).map((r) => r.port);
    expect(ports).toEqual(['30100', '30428']); // 22 / 6443 / '3o428' rejected
  });

  it('is a no-op for a same-provider workload on the same vnet', async () => {
    process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC = 'true';
    const workload = cluster({
      id: 'w',
      provider: 'hetzner',
      clusterType: ClusterType.WORKLOAD,
      // A node actually attached to the shared VNet has a private IP; without
      // one the kubeconfig falls back to the public address and the rule is
      // then required, which is what the two cases below assert.
      nodes: [{ ipAddress: '1.2.3.4', privateIp: '10.0.1.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    expect(peerOf(rulesFor('fw-ctl'))).toEqual([]); // no cross-provider workloads
    expect(peerOf(rulesFor('fw-w'))).toEqual([]); // same-provider → no 6443 rule
  });

  it('opens 6443 for a same-provider workload on a DIFFERENT vnet', async () => {
    // The defect that motivated the shared resolver: the kubeconfig already
    // baked this workload's public IP, while the rule was skipped because the
    // provider matched. Public endpoint, closed port, unmanageable cluster.
    const workload = cluster({
      id: 'w',
      provider: 'hetzner',
      clusterType: ClusterType.WORKLOAD,
      metadata: { vnetConfig: { vnetId: 'other-vnet' } },
      nodes: [{ ipAddress: '1.2.3.4', privateIp: '10.9.9.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    expect(peerOf(rulesFor('fw-w'))).toEqual([
      {
        description: 'flui:xprovider:apiserver',
        direction: 'in',
        protocol: 'tcp',
        port: '6443',
        sourceIps: ['5.6.7.8/32'],
      },
    ]);
  });

  it('opens 6443 when the control has no vnet recorded', async () => {
    const ctl = control();
    (ctl as any).metadata = {};
    const workload = cluster({
      id: 'w',
      clusterType: ClusterType.WORKLOAD,
      nodes: [{ ipAddress: '1.2.3.4', privateIp: '10.0.1.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', ctl),
      firewall('fw-w', workload),
    ]);

    await service.reconcileAllPeers();

    // The kubeconfig cannot prove the private path either, so it bakes the
    // public address — the rule has to follow it there.
    expect(peerOf(rulesFor('fw-w'))).toHaveLength(1);
  });

  it('strips stale peer rules and re-derives them (idempotent), never duplicating', async () => {
    const ctl = cluster({
      id: 'ctl',
      provider: 'hetzner',
      clusterType: ClusterType.CONTROL,
      masterIpAddress: '9.9.9.9',
    });
    const workload = cluster({
      id: 'w',
      provider: 'byos',
      clusterType: ClusterType.WORKLOAD,
      nodes: [{ ipAddress: '1.2.3.4' }] as any,
    });
    const fwW = firewall('fw-w', workload);
    fwW.desiredRules = [
      ...BASE_RULES,
      {
        description: 'flui:xprovider:apiserver',
        direction: 'in',
        protocol: 'tcp',
        port: '6443',
        sourceIps: ['0.0.0.0/32'],
      },
    ];
    list.mockResolvedValue([firewall('fw-ctl', ctl), fwW]);

    await service.reconcileAllPeers();

    const peer = peerOf(rulesFor('fw-w'));
    expect(peer).toHaveLength(1);
    expect(peer[0].sourceIps).toEqual(['9.9.9.9/32']); // re-derived to current master IP
  });

  it('resolves a firewall-less BYOS control and uses its public host for the 6443 peer rule', async () => {
    const byosControl = cluster({
      id: 'ctl-byos',
      provider: 'byos',
      clusterType: ClusterType.CONTROL,
      masterIpAddress: '10.88.0.2', // internal (e.g. Podman) address
      metadata: { byos: { host: '109.1.2.3' } },
    });
    const workload = cluster({
      id: 'w',
      provider: 'hetzner',
      clusterType: ClusterType.WORKLOAD,
      nodes: [{ ipAddress: '1.2.3.4' }] as any,
    });
    // The BYOS control owns NO firewall — it must still be resolved (from the
    // cluster repo) and its operator-declared public host must source the rule.
    list.mockResolvedValue([firewall('fw-w', workload)]);
    clusterFind.mockResolvedValue([byosControl]);

    await service.reconcileAllPeers();

    expect(peerOf(rulesFor('fw-w'))).toEqual([
      {
        description: 'flui:xprovider:apiserver',
        direction: 'in',
        protocol: 'tcp',
        port: '6443',
        sourceIps: ['109.1.2.3/32'],
      },
    ]);
  });

  it('skips deleted clusters (no rule, and no node IPs contributed)', async () => {
    process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC = 'true';
    const gone = cluster({
      id: 'w',
      provider: 'byos',
      status: ClusterStatus.DELETED,
      nodes: [{ ipAddress: '1.2.3.4' }] as any,
    });
    list.mockResolvedValue([
      firewall('fw-ctl', control()),
      firewall('fw-w', gone),
    ]);

    await service.reconcileAllPeers();

    expect(apply.mock.calls.some((c) => c[0] === 'fw-w')).toBe(false);
    expect(peerOf(rulesFor('fw-ctl'))).toEqual([]);
  });

  describe('the WireGuard overlay port', () => {
    const member = (clusterId: string, endpointHost: string | null = null) => ({
      role: 'member',
      clusterId,
      nodeId: `${clusterId}-n`,
      endpointHost,
    });
    const withOverlay = async (
      peers: unknown[],
      clusters: ClusterEntity[] = [],
    ) => {
      process.env.FLUI_WG_ENABLED = 'true';
      wgLivePeers.mockResolvedValue(peers);
      memberClusters = clusters;
      list.mockResolvedValue([firewall('fw-ctl', control())]);
      await service.reconcileAllPeers();
      return peerOf(rulesFor('fw-ctl'));
    };

    it('admits only the members, from where they dialled in', async () => {
      expect(await withOverlay([member('w', '5.6.7.8')])).toEqual([
        {
          description: 'flui:xprovider:wg-listen',
          direction: 'in',
          protocol: 'udp',
          port: '51821',
          sourceIps: ['5.6.7.8/32'],
        },
      ]);
    });

    it('admits a node before its first handshake, by the address Flui gave it', async () => {
      // A reserved peer has no endpoint yet; its node's public address is known.
      const workload = cluster({
        id: 'w',
        provider: 'ovh',
        clusterType: ClusterType.WORKLOAD,
        nodes: [{ ipAddress: '1.2.3.4' }, { ipAddress: '2001:db8::1' }] as any,
      });
      const [rule] = await withOverlay([member('w')], [workload]);
      expect(rule.sourceIps).toEqual(['1.2.3.4/32', '2001:db8::1/128']);
    });

    it('closes the port when no cluster is a member', async () => {
      expect(await withOverlay([])).toEqual([]);
    });

    it('opens nothing while the overlay is off', async () => {
      wgLivePeers.mockResolvedValue([member('w', '5.6.7.8')]);
      list.mockResolvedValue([firewall('fw-ctl', control())]);
      await service.reconcileAllPeers();
      expect(peerOf(rulesFor('fw-ctl'))).toEqual([]);
    });

    it('honours a configured port', async () => {
      process.env.FLUI_WG_PORT = '51999';
      const rules = await withOverlay([member('w', '5.6.7.8')]);
      expect(rules[0]).toMatchObject({ port: '51999' });
    });

    it('ignores a nonsensical port rather than rendering it', async () => {
      process.env.FLUI_WG_PORT = 'banana';
      const rules = await withOverlay([member('w', '5.6.7.8')]);
      expect(rules[0]).toMatchObject({ port: '51821' });
    });

    it('leaves the control alone and keeps the workload rules when the members cannot be read', async () => {
      process.env.FLUI_WG_ENABLED = 'true';
      wgLivePeers.mockRejectedValue(new Error('db down'));
      const workload = cluster({
        id: 'w',
        provider: 'ovh',
        clusterType: ClusterType.WORKLOAD,
        nodes: [{ ipAddress: '1.2.3.4', privateIp: '10.9.9.4' }] as any,
      });
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', workload),
      ]);

      await service.reconcileAllPeers();

      expect(apply.mock.calls.some((c) => c[0] === 'fw-ctl')).toBe(false);
      expect(peerOf(rulesFor('fw-w'))).toHaveLength(1);
    });

    it('admits a cluster being enrolled on the control alone, and says so when it cannot', async () => {
      process.env.FLUI_WG_ENABLED = 'true';
      const workload = cluster({
        id: 'w',
        provider: 'ovh',
        clusterType: ClusterType.WORKLOAD,
        nodes: [{ ipAddress: '1.2.3.4' }] as any,
      });
      memberClusters = [workload];
      list.mockResolvedValue([firewall('fw-ctl', control())]);

      await service.admitOverlayMembers('w');
      expect(peerOf(rulesFor('fw-ctl'))[0].sourceIps).toEqual(['1.2.3.4/32']);

      apply.mockRejectedValueOnce(new Error('provider said no'));
      await expect(service.admitOverlayMembers('w')).rejects.toThrow(
        'provider said no',
      );
    });

    it('sits alongside the obs ingest rules rather than replacing them', async () => {
      process.env.FLUI_OBS_INGEST_ENABLE_PUBLIC = 'true';
      process.env.FLUI_WG_ENABLED = 'true';
      wgLivePeers.mockResolvedValue([member('w', '5.6.7.8')]);
      const workload = cluster({
        id: 'w',
        provider: 'ovh',
        clusterType: ClusterType.WORKLOAD,
        nodes: [{ ipAddress: '1.2.3.4' }] as any,
      });
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', workload),
      ]);

      await service.reconcileAllPeers();

      const descriptions = peerOf(rulesFor('fw-ctl')).map((r) => r.description);
      expect(descriptions).toContain('flui:xprovider:wg-listen');
      expect(descriptions).toContain('flui:xprovider:obs-ingest-30100');
    });
  });

  describe('the public 6443 rule and the kubeconfig move together', () => {
    const crossProviderWorkload = () =>
      cluster({
        id: 'w',
        provider: 'ovh',
        clusterType: ClusterType.WORKLOAD,
        nodes: [
          {
            id: 'n1',
            nodeType: 'master',
            ipAddress: '1.2.3.4',
            privateIp: '10.9.9.4',
          },
        ] as any,
      });

    it('keeps the rule while the node is not on a working tunnel', async () => {
      wgNodeOverlay.mockResolvedValue({
        nodeAddress: '10.250.0.2',
        enrolled: false,
      });
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', crossProviderWorkload()),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toHaveLength(1);
    });

    it('keeps the public door open until the kubeconfig has actually moved', async () => {
      // The peer is enrolled, which used to be enough to withdraw the rule. It
      // is not: the kubeconfig still names the public address, so withdrawing
      // now leaves the control unable to reach the cluster at either address.
      // Seen live on a workload whose certificate did not yet name its overlay
      // address — public closed, tunnel unusable, cluster stranded.
      wgNodeOverlay.mockResolvedValue({
        nodeAddress: '10.250.0.2',
        enrolled: true,
      });
      const stillPublic = crossProviderWorkload();
      (stillPublic as any).kubeconfigEncrypted =
        'enc:server: https://1.2.3.4:6443';
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', stillPublic),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toHaveLength(1);
    });

    it('withdraws it once the kubeconfig names the overlay', async () => {
      wgNodeOverlay.mockResolvedValue({
        nodeAddress: '10.250.0.2',
        enrolled: true,
      });
      const moved = crossProviderWorkload();
      (moved as any).kubeconfigEncrypted =
        'enc:server: https://10.250.0.2:6443';
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', moved),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toEqual([]);
    });

    it('never reopens the public port once the kubeconfig has moved', async () => {
      // The peer has gone stale, which used to read as "back to public". The
      // kubeconfig already names the overlay address, so nothing would use that
      // port — reopening it would expose a door no one walks through.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      wgNodeOverlay.mockResolvedValue({
        nodeAddress: '10.250.0.2',
        enrolled: false,
      });
      const moved = crossProviderWorkload();
      (moved as any).kubeconfigEncrypted =
        'enc:server: https://10.250.0.2:6443';
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', moved),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toEqual([]);
    });

    it('keeps the rule when the overlay cannot be read at all', async () => {
      // A failure to answer must never be read as "the tunnel is fine".
      wgNodeOverlay.mockRejectedValue(new Error('db down'));
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', crossProviderWorkload()),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toHaveLength(1);
    });
  });

  describe('port 22 of a workload on the Flui network', () => {
    const workload = () =>
      cluster({
        id: 'w',
        provider: 'scaleway',
        clusterType: ClusterType.WORKLOAD,
        nodes: [
          { id: 'n1', nodeType: 'master', ipAddress: '1.2.3.4' },
          { id: 'n2', nodeType: 'worker', ipAddress: '1.2.3.5' },
        ] as any,
      });
    const peer = (nodeId: string, status: string) => ({
      role: 'member',
      clusterId: 'w',
      nodeId,
      status,
      endpointHost: null,
    });
    const reconcile = async (peers: unknown[]) => {
      process.env.FLUI_WG_ENABLED = 'true';
      wgLivePeers.mockResolvedValue(peers);
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', workload()),
      ]);
      await service.reconcileAllPeers();
      return rulesFor('fw-w');
    };

    it('stops facing the internet while every node is up on the tunnel: only the control is let in', async () => {
      const rules = await reconcile([
        peer('n1', 'active'),
        peer('n2', 'active'),
      ]);
      const ssh = rules.filter((r) => r.port === '22');
      expect(ssh).toEqual([
        {
          description: 'flui:xprovider:ssh-via-control',
          direction: 'in',
          protocol: 'tcp',
          port: '22',
          sourceIps: ['5.6.7.8/32'],
        },
      ]);
    });

    it('opens again on the pass after a node goes quiet', async () => {
      const rules = await reconcile([
        peer('n1', 'active'),
        peer('n2', 'stale'),
      ]);
      expect(
        rules.some((r) => r.description === 'flui:xprovider:ssh-via-control'),
      ).toBe(false);
      expect(rules.filter((r) => r.port === '22').length).toBeGreaterThan(0);
    });

    it('gives the operator their public 22 back after a cycle through the tunnel', async () => {
      process.env.FLUI_WG_ENABLED = 'true';
      const fw = firewall('fw-w', workload());
      remember.mockImplementation(async (_id: string, rules: unknown[]) => {
        fw.metadata = rules.length ? { suspendedPublicSsh: rules } : {};
      });
      list.mockResolvedValue([firewall('fw-ctl', control()), fw]);

      wgLivePeers.mockResolvedValue([
        peer('n1', 'active'),
        peer('n2', 'active'),
      ]);
      await service.reconcileAllPeers();
      fw.desiredRules = rulesFor('fw-w');
      expect(fw.desiredRules.some((r) => r.description === 'SSH')).toBe(false);

      apply.mockClear();
      wgLivePeers.mockResolvedValue([
        peer('n1', 'active'),
        peer('n2', 'stale'),
      ]);
      await service.reconcileAllPeers();
      expect(rulesFor('fw-w').filter((r) => r.port === '22')).toEqual([
        BASE_RULES[0],
      ]);
      expect(fw.metadata).toEqual({});
    });

    it('stays open where Flui comes from a private network, which is also let in to 6443', async () => {
      process.env.FLUI_WG_ENABLED = 'true';
      const own = workload();
      own.metadata = { controlSeenAt: '10.8.0.1' };
      wgLivePeers.mockResolvedValue([
        peer('n1', 'active'),
        peer('n2', 'active'),
      ]);
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', own),
      ]);
      await service.reconcileAllPeers();
      const rules = rulesFor('fw-w');
      expect(
        rules.some((r) => r.description === 'flui:xprovider:ssh-via-control'),
      ).toBe(false);
      expect(rules.filter((r) => r.port === '22')).toEqual([BASE_RULES[0]]);
      expect(
        rules.find((r) => r.description === 'flui:xprovider:apiserver')
          ?.sourceIps,
      ).toEqual(['5.6.7.8/32', '10.8.0.1/32']);
    });

    it('stays open while a node is not on the tunnel at all', async () => {
      const rules = await reconcile([peer('n1', 'active')]);
      expect(
        rules.some((r) => r.description === 'flui:xprovider:ssh-via-control'),
      ).toBe(false);
    });

    describe('on servers a person brought', () => {
      const ownServers = () => ({ ...workload(), provider: 'byos' }) as never;
      const reconcileOwn = async () => {
        process.env.FLUI_WG_ENABLED = 'true';
        wgLivePeers.mockResolvedValue([
          peer('n1', 'active'),
          peer('n2', 'active'),
        ]);
        list.mockResolvedValue([
          firewall('fw-ctl', control()),
          firewall('fw-w', ownServers()),
        ]);
        await service.reconcileAllPeers();
        return rulesFor('fw-w').filter((r) => r.port === '22');
      };
      afterEach(() => {
        delete process.env.FLUI_OWN_SERVERS_SSH_THROUGH_CONTROL;
      });

      it('keeps port 22 open, so the person’s own key always works', async () => {
        expect(await reconcileOwn()).toEqual([BASE_RULES[0]]);
      });

      it('closes it behind the control only when the installation asks', async () => {
        process.env.FLUI_OWN_SERVERS_SSH_THROUGH_CONTROL = 'on';
        expect((await reconcileOwn()).map((r) => r.description)).toEqual([
          'flui:xprovider:ssh-via-control',
        ]);
      });
    });

    it('stays as it was when the Flui network is off', async () => {
      process.env.FLUI_WG_ENABLED = 'false';
      wgLivePeers.mockResolvedValue([
        peer('n1', 'active'),
        peer('n2', 'active'),
      ]);
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', workload()),
      ]);
      await service.reconcileAllPeers();
      expect(
        rulesFor('fw-w').some(
          (r) => r.description === 'flui:xprovider:ssh-via-control',
        ),
      ).toBe(false);
    });
  });

  describe('temporary direct links', () => {
    const overlayWorkload = () => {
      const w = cluster({
        id: 'w',
        provider: 'ovh',
        clusterType: ClusterType.WORKLOAD,
        nodes: [{ id: 'n1', nodeType: 'master', ipAddress: '1.2.3.4' }] as any,
      });
      (w as any).kubeconfigEncrypted = 'enc:server: https://10.250.0.2:6443';
      return w;
    };
    const link = (over: Record<string, unknown> = {}) => ({
      id: 'abcdef12-0000-0000-0000-000000000000',
      listenerClusterId: 'w',
      dialerClusterId: 'other',
      listenPort: 51821,
      dialerEgressIp: '8.8.8.8',
      state: 'open',
      ...over,
    });

    beforeEach(() => {
      process.env.FLUI_WG_ENABLED = 'true';
      wgNodeOverlay.mockResolvedValue({
        nodeAddress: '10.250.0.2',
        enrolled: true,
      });
    });

    it('opens the link port on the listener to the dialer only, even when its API server is on the overlay', async () => {
      linkRows.push(link());
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', overlayWorkload()),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toEqual([
        {
          description: 'flui:xprovider:wg-link:abcdef12',
          direction: 'in',
          protocol: 'udp',
          port: '51821',
          sourceIps: ['8.8.8.8/32'],
        },
      ]);
      expect(
        peerOf(rulesFor('fw-ctl')).some((r) =>
          r.description?.includes('wg-link'),
        ),
      ).toBe(false);
    });

    it('drops the rule once the link is closing', async () => {
      linkRows.push(link({ state: 'closing' }));
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', overlayWorkload()),
      ]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toEqual([]);
    });

    it('is not kept alive by a saved copy of the rule', async () => {
      const fw = firewall('fw-w', overlayWorkload());
      fw.desiredRules = [
        ...BASE_RULES,
        {
          description: 'flui:xprovider:wg-link:abcdef12',
          direction: 'in',
          protocol: 'udp',
          port: '51821',
          sourceIps: ['8.8.8.8/32'],
        },
      ];
      list.mockResolvedValue([firewall('fw-ctl', control()), fw]);

      await service.reconcileAllPeers();

      expect(peerOf(rulesFor('fw-w'))).toEqual([]);
    });

    it('admits a link on the listener cluster alone, at once', async () => {
      linkRows.push(link());
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', overlayWorkload()),
      ]);

      await service.admitLinks('w');

      expect(apply).toHaveBeenCalledTimes(1);
      expect(peerOf(rulesFor('fw-w'))).toHaveLength(1);
    });

    it('opens nothing while the Flui network is off', async () => {
      process.env.FLUI_WG_ENABLED = 'false';
      linkRows.push(link());
      list.mockResolvedValue([
        firewall('fw-ctl', control()),
        firewall('fw-w', overlayWorkload()),
      ]);

      await service.reconcileAllPeers();

      expect(
        peerOf(rulesFor('fw-w')).some((r) =>
          r.description?.includes('wg-link'),
        ),
      ).toBe(false);
    });
  });
});
