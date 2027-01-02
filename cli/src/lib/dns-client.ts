import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';

/** As `flui provider list` names it, or `none`. */
export type DnsProviderName = string;
export type DnsReplicaStatus =
  | 'pending'
  | 'populating'
  | 'active'
  | 'degraded'
  | 'disabled';

export interface DnsReplica {
  id: string;
  dnsZoneId: string;
  dnsProvider: DnsProviderName;
  providerZoneId: string;
  status: DnsReplicaStatus;
  lastReconciledAt?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DnsZone {
  id: string;
  providerZoneId: string;
  zoneName: string;
  dnsProvider: DnsProviderName;
  dnsBeta?: boolean;
  description?: string;
  recordTtlSeconds: number;
  replicas: DnsReplica[];
  createdAt: string;
  updatedAt: string;
}

export interface ReplicaDiffReport {
  provider: DnsProviderName;
  providerZoneId: string;
  created: number;
  updated: number;
  orphansDeleted: number;
  mismatches: Array<{
    name: string;
    type: string;
    expected: string;
    actual: string;
  }>;
  errors: string[];
}

export interface ClusterZoneAssignment {
  id: string;
  dnsZoneId: string;
  dnsZone: { zoneName: string; dnsProvider: DnsProviderName };
  wildcardCertificate: boolean;
  reconciliationStatus: string;
  certificateProvider?: string;
  acmeEmail?: string;
  lastReconciliationAt?: string | null;
  errorMessage?: string | null;
}

export interface AssignZoneInput {
  dnsZoneId: string;
  certificateProvider?: string;
  acmeEmail?: string;
  wildcardCertificate?: boolean;
}

/**
 * The one record that decides whether a newly deployed application answers at
 * once or about a minute later.
 *
 * Every application on a cluster is published at `<slug>.<cluster>.<zone>` and
 * points at the same address, so one wildcard covers all of them — including
 * the ones that do not exist yet, which is the part that matters: a name that
 * already resolves has nothing left to propagate.
 */
export interface AcmeResolvers {
  pinned: boolean;
  nameservers: string | null;
  says: string;
  changed: boolean;
}

export interface ClusterWildcard {
  status: 'published' | 'absent' | 'foreign' | 'unknown' | 'unavailable';
  fqdn: string | null;
  hostnamePattern: string | null;
  expectedValue: string | null;
  actualValue: string | null;
}

export interface RegisterReplicaInput {
  dnsProvider: DnsProviderName;
  providerZoneId?: string;
}

/**
 * Client for dual-provider DNS redundancy. A logical zone (`/dns/zones`) can be
 * published on additional providers as replicas; every record Flui writes fans
 * out to each active replica, and a cron reconciles them from Flui state.
 */
export class DnsClient {
  private readonly api: ApiClient;

  constructor(api: ApiClient) {
    this.api = api;
  }

  static fromConfig(): DnsClient {
    const cfg = new ConfigStorage();
    const apiUrl = cfg.getApiUrlOrThrow();
    const apiKey = cfg.getApiKeyOrThrow();
    return new DnsClient(new ApiClient({ baseUrl: apiUrl, apiKey }));
  }

  /** The zones a cluster publishes applications under. */
  async listAssignments(clusterId: string): Promise<ClusterZoneAssignment[]> {
    return this.api.get<ClusterZoneAssignment[]>(
      `/clusters/${encodeURIComponent(clusterId)}/dns-zone/list`,
    );
  }

  /**
   * Bind a zone to a cluster, so applications are published under it.
   *
   * Done once per cluster and again at every rebuild, which is why it belongs
   * here and not only on a screen.
   */
  async assignZone(
    clusterId: string,
    input: AssignZoneInput,
  ): Promise<ClusterZoneAssignment> {
    return this.api.post<ClusterZoneAssignment>(
      `/clusters/${encodeURIComponent(clusterId)}/dns-zone`,
      input,
    );
  }

  /**
   * Withdraw the records Flui published for the cluster in the zone, then
   * unbind it. Refused (409) while application addresses still use the zone.
   */
  async removeAssignment(
    clusterId: string,
    assignmentId: string,
  ): Promise<void> {
    await this.api.delete(
      `/clusters/${encodeURIComponent(clusterId)}` +
        `/dns-zone/${encodeURIComponent(assignmentId)}`,
    );
  }

  /**
   * Re-apply what the cluster needs for the zone: the DNS-01 credentials, the
   * issuer solvers covering every assigned zone, and the wildcard record.
   *
   * Returns at once with the assignment in RECONCILING — the cluster work runs
   * in the background, so the answer is a starting point, not an outcome.
   */
  async reconcileAssignment(
    clusterId: string,
    assignmentId: string,
  ): Promise<ClusterZoneAssignment> {
    return this.api.post<ClusterZoneAssignment>(
      `/clusters/${encodeURIComponent(clusterId)}` +
        `/dns-zone/${encodeURIComponent(assignmentId)}/reconcile`,
    );
  }

  /** How cert-manager checks names before asking for a certificate; null when unreadable. */
  async getAcmeResolvers(clusterId: string): Promise<AcmeResolvers | null> {
    return this.api.get<AcmeResolvers | null>(
      `/clusters/${encodeURIComponent(clusterId)}/dns-zone/acme-resolvers`,
    );
  }

  /** Point those checks at public resolvers; a cluster already set is left alone. */
  async pinAcmeResolvers(clusterId: string): Promise<AcmeResolvers | null> {
    return this.api.post<AcmeResolvers | null>(
      `/clusters/${encodeURIComponent(clusterId)}/dns-zone/acme-resolvers`,
    );
  }

  /** Whether one record covers every application on this cluster. */
  async getWildcard(
    clusterId: string,
    assignmentId: string,
  ): Promise<ClusterWildcard> {
    return this.api.get<ClusterWildcard>(
      this.wildcardPath(clusterId, assignmentId),
    );
  }

  /** Publish it. Never overwrites a wildcard that points somewhere else. */
  async publishWildcard(
    clusterId: string,
    assignmentId: string,
  ): Promise<ClusterWildcard> {
    return this.api.post<ClusterWildcard>(
      this.wildcardPath(clusterId, assignmentId),
      {},
    );
  }

  private wildcardPath(clusterId: string, assignmentId: string): string {
    return (
      `/clusters/${encodeURIComponent(clusterId)}` +
      `/dns-zone/${encodeURIComponent(assignmentId)}/wildcard`
    );
  }

  async listZones(): Promise<DnsZone[]> {
    return this.api.get('/dns/zones');
  }

  /** Registers a zone held by the provider, or a domain inside one. */
  async registerZone(input: {
    zoneName: string;
    dnsProvider: DnsProviderName;
  }): Promise<DnsZone> {
    return this.api.post('/dns/zones', input);
  }

  async listReplicas(zoneId: string): Promise<DnsReplica[]> {
    return this.api.get(`/dns/zones/${zoneId}/replicas`);
  }

  async registerReplica(
    zoneId: string,
    input: RegisterReplicaInput,
  ): Promise<DnsReplica> {
    return this.api.post(`/dns/zones/${zoneId}/replicas`, input);
  }

  async populateReplica(
    zoneId: string,
    replicaId: string,
  ): Promise<ReplicaDiffReport> {
    return this.api.post(`/dns/zones/${zoneId}/replicas/${replicaId}/populate`);
  }

  async verifyReplica(
    zoneId: string,
    replicaId: string,
  ): Promise<ReplicaDiffReport> {
    return this.api.post(`/dns/zones/${zoneId}/replicas/${replicaId}/verify`);
  }

  async disableReplica(zoneId: string, replicaId: string): Promise<DnsReplica> {
    return this.api.post(`/dns/zones/${zoneId}/replicas/${replicaId}/disable`);
  }

  async enableReplica(zoneId: string, replicaId: string): Promise<DnsReplica> {
    return this.api.post(`/dns/zones/${zoneId}/replicas/${replicaId}/enable`);
  }

  async removeReplica(zoneId: string, replicaId: string): Promise<void> {
    return this.api.delete(`/dns/zones/${zoneId}/replicas/${replicaId}`);
  }
}
