import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
  isControlClusterType,
} from '../../clusters/entities/cluster.entity';
import { FirewallRuleDto } from '../../../providers/dto/firewall.dto';
import { NodeType } from '../../clusters/entities/cluster-node.entity';
import {
  WireGuardPeerRole,
  WireGuardPeerStatus,
} from '../../networking/entities/wireguard-peer.entity';
import {
  WireGuardLinkEntity,
  WireGuardLinkState,
} from '../../networking/entities/wireguard-link.entity';
import { SSH_VIA_CONTROL_RULE } from '../../../providers/core/firewall/nftables-ruleset';
import { ClusterFirewallEntity } from '../entities/cluster-firewall.entity';
import { ManagementAddressResolver } from '../../shared/services/management-address.resolver';
import { WireGuardPeerService } from '../../networking/services/wireguard-peer.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import {
  observabilityIngestPorts,
  publicObservabilityIngestOpen,
  NODEPORT_MIN,
  NODEPORT_MAX,
} from '../../networking/observability-ingest';
import { FirewallDesiredStateService } from './firewall-desired-state.service';
import { FirewallReconciliationService } from './firewall-reconciliation.service';
import { controlSeenAt } from '../../networking/control-seen-at';
import { managementNetworkOn } from '../../networking/management-network.state';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../../clusters/utils/live-control-cluster.util';

/** Marks the dynamic, cluster-topology-derived rules this service owns. */
const PEER_RULE_PREFIX = 'flui:xprovider:';
/** The Flui overlay's listen port. Not WireGuard's 51820: k3s would claim that
 *  if flannel were ever switched to its wireguard-native backend. */
const DEFAULT_WG_PORT = 51821;
const API_SERVER_PORT = '6443';

/**
 * Servers a person brought keep port 22 open, so their own key works whether
 * or not Flui's control is there to let them through. An installation can
 * still close it behind the control, at the cost of reaching such a server
 * only from its provider's console while the control is gone.
 */
export function ownServersSshThroughControl(env = process.env): boolean {
  const raw = env.FLUI_OWN_SERVERS_SSH_THROUGH_CONTROL?.trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'on';
}

/**
 * Same-provider clusters talk to the master over the shared VNet (subnet CIDR
 * rules the templates already carry). A workload on a *different* provider than
 * the master cannot — its traffic must cross the public interface. This service
 * derives, from live cluster state, the extra allow-rules that open exactly
 * those cross-provider channels, recomputed every reconcile because node public
 * IPs change on rescale/recreation.
 *
 * Two channels, deliberately treated differently by blast radius:
 *   - API server (6443): opened on a cross-provider workload to the master's
 *     public IP. Safe by default — K3s 6443 is native client-cert mTLS, so the
 *     open port grants no access without the cert.
 *   - Observability ingest (Loki/metrics NodePorts): the master's ingest is
 *     UNAUTHENTICATED plaintext today (auth lives in the external
 *     bootstrap-scripts repo and is not yet on the push path). Opening it
 *     publicly would make a source-IP allow-list the only control in front of a
 *     public write endpoint into the control plane's telemetry. So it is
 *     OFF by default and gated behind FLUI_OBS_INGEST_ENABLE_PUBLIC=true, which
 *     an operator should set only once the ingest path is token+TLS gated.
 *
 * Deployments with no cross-provider pair get nothing — a no-op for the common
 * same-provider case.
 */
@Injectable()
export class CrossProviderFirewallService {
  private readonly logger = new Logger(CrossProviderFirewallService.name);

  constructor(
    private readonly desiredState: FirewallDesiredStateService,
    private readonly reconciliation: FirewallReconciliationService,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly managementAddress: ManagementAddressResolver,
    private readonly wgPeers: WireGuardPeerService,
    private readonly encryption: EncryptionService,
    @Optional()
    @InjectRepository(WireGuardLinkEntity)
    private readonly wgLinks?: Repository<WireGuardLinkEntity>,
  ) {}

  async reconcileAllPeers(): Promise<void> {
    const firewalls = await this.desiredState.listFirewalls();
    const clusters = firewalls
      .map((f) => f.cluster)
      .filter((c): c is ClusterEntity => !!c);

    // Resolve the control authoritatively from cluster state, not from the
    // firewall set: a BYOS control is operator-wired and owns no cloud firewall,
    // so scraping it from firewalls would miss it and skip every peer rule.
    const control = await this.resolveControlCluster();
    if (!control) {
      this.logger.debug('[fw-xprovider] no control cluster — nothing to do');
      return;
    }

    const crossWorkloadNodeIps = this.collectCrossWorkloadNodeIps(
      clusters,
      control,
    );

    if (crossWorkloadNodeIps.length > 0 && this.publicObsIngestEnabled()) {
      this.logger.warn(
        '[fw-xprovider] FLUI_OBS_INGEST_ENABLE_PUBLIC is on — the control obs ingest ' +
          'ports will be opened to workload node IPs. Ensure Loki/vmsingle require a ' +
          'token over TLS; the source-IP allow-list is not sufficient alone.',
      );
    }

    // The one inbound rule the overlay needs anywhere: members dial out and
    // hold the tunnel open, so only the control cluster has to listen — and
    // only to its members.
    const wgSources = await this.overlaySourcesOrNull();

    for (const fw of firewalls) {
      if (!fw.cluster || fw.cluster.status === ClusterStatus.DELETED) continue;
      const isControl = fw.cluster.id === control.id;
      // Unreadable members: the control keeps the rule it has rather than
      // closing the tunnel on everyone for one failed read.
      if (isControl && wgSources === null) continue;
      try {
        await this.reconcileFirewallPeers(
          fw,
          control,
          crossWorkloadNodeIps,
          wgSources ?? [],
        );
      } catch (err: any) {
        this.logger.error(
          `[fw-xprovider] firewall ${fw.id} (cluster ${fw.cluster?.id}) failed: ${err?.message ?? err}`,
        );
      }
    }
  }

  /**
   * Lets the nodes of `clusterId` through the control's tunnel port before they
   * dial in, and drops members that have left. Throws, so an enrolment can
   * record why a node could not reach the control.
   */
  async admitOverlayMembers(clusterId?: string): Promise<void> {
    if (!this.overlayEnabled()) return;
    const control = await this.resolveControlCluster();
    if (!control) return;
    const fw = (await this.desiredState.listFirewalls()).find(
      (f) => f.cluster?.id === control.id,
    );
    if (!fw) return;
    const sources = await this.overlaySources(clusterId ? [clusterId] : []);
    await this.reconcileFirewallPeers(fw, control, [], sources);
  }

  /**
   * Re-derives the firewall of the cluster that listens for a temporary link,
   * right away, when a link opens or closes. Throws, so the link can tell why
   * its port is not open.
   */
  async admitLinks(clusterId: string): Promise<void> {
    if (!this.overlayEnabled()) return;
    await this.rederive(clusterId);
  }

  /**
   * Lets the control reach the API server of a cluster as soon as it has one,
   * rather than at the next sweep, minutes later.
   */
  async admitControl(clusterId: string): Promise<void> {
    await this.rederive(clusterId);
  }

  private async rederive(clusterId: string): Promise<void> {
    const control = await this.resolveControlCluster();
    if (!control) return;
    const fw = (await this.desiredState.listFirewalls()).find(
      (f) => f.cluster?.id === clusterId,
    );
    if (!fw) return;
    const sources =
      fw.cluster.id === control.id ? await this.overlaySources() : [];
    await this.reconcileFirewallPeers(fw, control, [], sources);
  }

  /** Load control-type clusters (with nodes) straight from the repository so a
   *  firewall-less BYOS control is still resolved. */
  private async resolveControlCluster(): Promise<ClusterEntity | undefined> {
    const candidates = await this.clusterRepository.find({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
      relations: ['nodes'],
    });
    return this.pickControlCluster(candidates);
  }

  /** Match getControlCluster()'s resolution: prefer a real CONTROL over a legacy
   *  OBSERVABILITY row, then the most recently created, so the firewall and the
   *  observability wiring never disagree on which master is the target. */
  private pickControlCluster(
    clusters: ClusterEntity[],
  ): ClusterEntity | undefined {
    const candidates = clusters.filter(
      (c) =>
        isControlClusterType(c.clusterType) &&
        c.status !== ClusterStatus.DELETED,
    );
    if (candidates.length <= 1) return candidates[0];
    const rank = (c: ClusterEntity) =>
      c.clusterType === ClusterType.CONTROL ? 0 : 1;
    return [...candidates].sort((a, b) => {
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      return (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
    })[0];
  }

  private collectCrossWorkloadNodeIps(
    clusters: ClusterEntity[],
    control: ClusterEntity,
  ): string[] {
    // Derived from the very call that told those nodes where to push, so the
    // allow-list and the push target can never drift apart: a node sent to the
    // control's public address must be allowed in on it.
    const ips = clusters
      .filter(
        (c) =>
          !isControlClusterType(c.clusterType) &&
          c.status === ClusterStatus.READY &&
          this.managementAddress.controlEndpointFor(c, control)?.path ===
            'public',
      )
      .flatMap((c) => (c.nodes ?? []).map((n) => n.ipAddress))
      .filter((ip): ip is string => !!ip);
    return [...new Set(ips)];
  }

  private async reconcileFirewallPeers(
    fw: ClusterFirewallEntity,
    control: ClusterEntity,
    crossWorkloadNodeIps: string[],
    wgEgressIps: string[],
  ): Promise<void> {
    const cluster = fw.cluster;
    const master =
      (cluster.nodes ?? []).find((n) => n.nodeType === NodeType.MASTER) ??
      (cluster.nodes ?? [])[0];
    const nodeOverlay = master
      ? await this.wgPeers.nodeOverlayFor(master.id).catch(() => undefined)
      : undefined;
    const peerRules = this.computePeerRules(
      cluster,
      control,
      crossWorkloadNodeIps,
      wgEgressIps,
      nodeOverlay,
    );
    const sshViaControl = await this.sshViaControlRule(cluster, control);
    if (sshViaControl) peerRules.push(sshViaControl);
    peerRules.push(...(await this.linkRules(cluster.id)));
    const baseRules = await this.baseRulesKeepingSsh(
      fw,
      Boolean(sshViaControl),
    );
    const merged = [...baseRules, ...peerRules];
    // updateAndApplyRules is a no-op when the canonical hash is unchanged, so
    // this only touches the provider when a peer IP actually moved.
    await this.reconciliation.updateAndApplyRules(fw.id, merged);
  }

  /**
   * What the operator wrote, less what this service owns. While SSH goes
   * through the control the public 22 is set aside, not dropped: it comes
   * back as it was on the pass after the tunnel goes quiet.
   */
  private async baseRulesKeepingSsh(
    fw: ClusterFirewallEntity,
    sshThroughControl: boolean,
  ): Promise<FirewallRuleDto[]> {
    const own = (fw.desiredRules ?? []).filter((r) => !this.isPeerRule(r));
    const suspended: FirewallRuleDto[] =
      (fw.metadata as { suspendedPublicSsh?: FirewallRuleDto[] } | null)
        ?.suspendedPublicSsh ?? [];

    if (sshThroughControl) {
      const publicSsh = own.filter(isPublicSsh);
      const kept = [...suspended];
      for (const rule of publicSsh) {
        if (!kept.some((k) => sameRule(k, rule))) kept.push(rule);
      }
      if (kept.length !== suspended.length) {
        await this.desiredState.rememberSuspendedSsh(fw.id, kept);
      }
      return own.filter((r) => !isPublicSsh(r));
    }

    if (suspended.length === 0) return own;
    await this.desiredState.rememberSuspendedSsh(fw.id, []);
    return own.some(isPublicSsh) ? own : [...suspended, ...own];
  }

  private controlPeerRules(
    crossWorkloadNodeIps: string[],
    wgEgressIps: string[],
  ): FirewallRuleDto[] {
    const rules: FirewallRuleDto[] = [];
    const listen = this.wgListenRule(wgEgressIps);
    if (listen) rules.push(listen);
    // Unauthenticated ingest stays vnet-only unless explicitly opted in.
    if (!this.publicObsIngestEnabled()) return rules;
    if (crossWorkloadNodeIps.length === 0) return rules;
    const ports = this.obsIngestNodePorts();
    if (ports.length === 0) return rules;
    const sourceIps = crossWorkloadNodeIps.map((ip) => `${ip}/32`);
    return [
      ...rules,
      ...ports.map((port) => ({
        description: `${PEER_RULE_PREFIX}obs-ingest-${port}`,
        direction: 'in' as const,
        protocol: 'tcp' as const,
        port,
        sourceIps,
      })),
    ];
  }

  private computePeerRules(
    cluster: ClusterEntity,
    control: ClusterEntity,
    crossWorkloadNodeIps: string[],
    wgEgressIps: string[],
    nodeOverlay?: { nodeAddress: string; enrolled: boolean },
  ): FirewallRuleDto[] {
    if (isControlClusterType(cluster.clusterType)) {
      return this.controlPeerRules(crossWorkloadNodeIps, wgEgressIps);
    }

    // Workload: the rule follows the kubeconfig, never a parallel predicate,
    // so a public API-server endpoint can never exist without the rule that
    // opens 6443 to it.
    const master =
      (cluster.nodes ?? []).find((n) => n.nodeType === NodeType.MASTER) ??
      (cluster.nodes ?? [])[0];
    if (!master) return [];
    // This rule governs the public path and nothing else. The tunnel is admitted
    // on the host by interface (`iifname flui0`), which no source address can
    // express and which stays true however the control's address changes; on a
    // provider firewall the tunnel is invisible anyway, since it only ever sees
    // the outer UDP. So when the path stops being public there is nothing left
    // here to open.
    // Asked of the stored kubeconfig, which is where the choice is actually
    // written down — not re-derived from peer health. Two reasons, and the
    // second is the one that hurt: health flaps, so a rule derived from it
    // reopens the public port on every stale handshake; and worse, it withdrew
    // the rule the moment a peer enrolled, closing the old door before anything
    // had proved the new one open. Seen live — a workload whose certificate did
    // not yet name its overlay address was left reachable at neither.
    //
    // The rule now follows the address the control will actually dial. It goes
    // when the kubeconfig moves, and not one pass earlier.
    const addressed = this.addressedAt(cluster);
    const publicIp = this.trim(master.ipAddress);
    if (addressed) {
      if (!publicIp || addressed !== publicIp) return [];
    } else {
      // Before the first kubeconfig exists there is nothing to follow, so fall
      // back to the endpoint the creation path is about to choose.
      const endpoint = this.managementAddress.apiServerEndpointFor(
        cluster,
        master,
        control,
        nodeOverlay,
      );
      if (endpoint?.path !== 'public') return [];
    }

    const controlIp = this.managementAddress.publicAddressOf(control);
    if (!controlIp) return [];
    const seenAt = controlSeenAt(cluster);
    // The API can run on any control node, so any of them is where the call
    // to this API server comes from — the same set the SSH rule admits.
    const sources = [
      ...new Set([
        controlIp,
        ...FirewallReconciliationService.controlEgressIps(control),
        ...(seenAt ? [seenAt] : []),
      ]),
    ];
    return [
      {
        description: `${PEER_RULE_PREFIX}apiserver`,
        direction: 'in',
        protocol: 'tcp',
        port: API_SERVER_PORT,
        sourceIps: sources.map((ip) =>
          ip.includes(':') ? `${ip}/128` : `${ip}/32`,
        ),
      },
    ];
  }

  /**
   * Only the members: the addresses they dialled in from and the addresses of
   * their nodes, which Flui knows before a node first dials in. That is what
   * breaks the circle of "known only after it has joined".
   */
  private wgListenRule(sources: string[]): FirewallRuleDto | null {
    if (!this.overlayEnabled() || !sources.length) return null;
    return {
      description: `${PEER_RULE_PREFIX}wg-listen`,
      direction: 'in',
      protocol: 'udp',
      port: String(this.wgPort()),
      sourceIps: sources,
    };
  }

  /**
   * One inbound UDP rule per open temporary link this cluster listens for,
   * from the dialer's address only. Outside `computePeerRules` on purpose: a
   * workload whose API server is on the overlay gets no peer rule there, and a
   * link is needed exactly then. Re-derived every pass, so a closed link loses
   * its rule even if a saved copy says otherwise.
   */
  private async linkRules(clusterId: string): Promise<FirewallRuleDto[]> {
    if (!this.wgLinks || !this.overlayEnabled()) return [];
    const open = await this.wgLinks.find({
      where: { listenerClusterId: clusterId, state: WireGuardLinkState.OPEN },
    });
    return open
      .filter((l) => !!l.dialerEgressIp?.trim())
      .map((l) => {
        const ip = (l.dialerEgressIp as string).trim();
        return {
          description: `${PEER_RULE_PREFIX}wg-link:${l.id.slice(0, 8)}`,
          direction: 'in' as const,
          protocol: 'udp' as const,
          port: String(l.listenPort),
          sourceIps: [ip.includes(':') ? `${ip}/128` : `${ip}/32`],
        };
      });
  }

  /**
   * A workload whose every node is up on the Flui network is reached through
   * the control, so its port 22 stops facing the internet: only the control's
   * address is let in (the tunnel itself never shows on a provider firewall,
   * and a host firewall admits it by interface). The moment any of its nodes
   * goes quiet this rule is not produced and the public rule comes back on the
   * same pass. Never on servers a person brought, unless the installation asks,
   * nor on those Flui comes to over a private network, whose address there can
   * change under it.
   */
  private async sshViaControlRule(
    cluster: ClusterEntity,
    control: ClusterEntity,
  ): Promise<FirewallRuleDto | null> {
    if (!this.overlayEnabled() || isControlClusterType(cluster.clusterType))
      return null;
    if (controlSeenAt(cluster)) return null;
    if (
      cluster.provider === CloudProvider.BYOS &&
      !ownServersSshThroughControl()
    )
      return null;
    // Every control node: the API can run on any of them, so any is where the
    // SSH comes from.
    const controlIps = FirewallReconciliationService.controlEgressIps(control);
    if (!controlIps.length) return null;
    // Unreadable members prove nothing about the tunnel: the port stays as it was.
    const live = await this.wgPeers.livePeers().catch(() => null);
    if (!live) return null;
    const members = live.filter(
      (p) => p.role === WireGuardPeerRole.MEMBER && p.clusterId === cluster.id,
    );
    const nodes = (cluster.nodes ?? []).length;
    if (!members.length || members.length < nodes) return null;
    if (members.some((p) => p.status !== WireGuardPeerStatus.ACTIVE))
      return null;
    return {
      description: SSH_VIA_CONTROL_RULE,
      direction: 'in',
      protocol: 'tcp',
      port: '22',
      sourceIps: controlIps.map((ip) =>
        ip.includes(':') ? `${ip}/128` : `${ip}/32`,
      ),
    };
  }

  /** The host the stored kubeconfig names, or nothing if there is none to read. */
  private addressedAt(cluster: ClusterEntity): string | undefined {
    if (!cluster.kubeconfigEncrypted) return undefined;
    try {
      return /\bserver:\s*https:\/\/([^\s:/]+|\[[^\]]+\])/.exec(
        this.encryption.decrypt(cluster.kubeconfigEncrypted),
      )?.[1];
    } catch {
      // Unreadable is not proof of anything.
      return undefined;
    }
  }

  private trim(value: string | null | undefined): string | undefined {
    const t = value?.trim();
    return t || undefined;
  }

  private isPeerRule(rule: FirewallRuleDto): boolean {
    return !!rule.description?.startsWith(PEER_RULE_PREFIX);
  }

  /**
   * Addresses the overlay's members may dial in from, or null when they could
   * not be read. A failure here must not take the whole firewall reconcile with
   * it: the public rules this service also owns keep existing clusters
   * manageable, and they are not the overlay's to break.
   */
  private async overlaySourcesOrNull(): Promise<string[] | null> {
    if (!this.overlayEnabled()) return [];
    try {
      return await this.overlaySources();
    } catch (err: any) {
      this.logger.warn(
        `[fw-xprovider] could not read overlay members (${err?.message ?? err}) — ` +
          `keeping the control's tunnel rule as it is this pass`,
      );
      return null;
    }
  }

  /**
   * Every live member's last endpoint, plus the public address of every node
   * of a cluster that has a member — reserved addresses included, so a node is
   * admitted before its first handshake. A cluster that left has no live peer
   * and drops out.
   */
  private async overlaySources(
    extraClusterIds: string[] = [],
  ): Promise<string[]> {
    const members = (await this.wgPeers.livePeers()).filter(
      (p) => p.role === WireGuardPeerRole.MEMBER,
    );
    const clusterIds = [
      ...new Set([...members.map((m) => m.clusterId), ...extraClusterIds]),
    ].filter(Boolean);
    const clusters = clusterIds.length
      ? await this.clusterRepository.find({
          where: { id: In(clusterIds) },
          relations: ['nodes'],
        })
      : [];
    const hosts = [
      ...members.map((m) => m.endpointHost),
      ...clusters
        .filter(
          (c) =>
            !isControlClusterType(c.clusterType) &&
            c.status !== ClusterStatus.DELETED,
        )
        .flatMap((c) => (c.nodes ?? []).map((n) => n.ipAddress)),
    ]
      .map((h) => this.trim(h))
      .filter((h): h is string => !!h);
    return [...new Set(hosts)]
      .sort()
      .map((h) => (h.includes(':') ? `${h}/128` : `${h}/32`));
  }

  private overlayEnabled(): boolean {
    return managementNetworkOn();
  }

  private wgPort(): number {
    const raw = Number(process.env.FLUI_WG_PORT);
    return Number.isInteger(raw) && raw > 0 && raw < 65536
      ? raw
      : DEFAULT_WG_PORT;
  }

  private publicObsIngestEnabled(): boolean {
    return publicObservabilityIngestOpen();
  }

  /** Only well-formed NodePorts (30000–32767) — a typo must never open an
   *  arbitrary control-plane port (e.g. 22 / 6443 / 5432) publicly. */
  private obsIngestNodePorts(): string[] {
    const { ports, rejected } = observabilityIngestPorts();
    for (const bad of rejected) {
      this.logger.warn(
        `[fw-xprovider] ignoring invalid ingest NodePort '${bad}' (must be an integer ${NODEPORT_MIN}-${NODEPORT_MAX})`,
      );
    }
    return ports.map(String);
  }
}

/** A rule that opens port 22 to more than the control: the one that goes. */
function isPublicSsh(rule: FirewallRuleDto): boolean {
  return (
    rule.direction === 'in' && rule.protocol === 'tcp' && rule.port === '22'
  );
}

function sameRule(a: FirewallRuleDto, b: FirewallRuleDto): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
