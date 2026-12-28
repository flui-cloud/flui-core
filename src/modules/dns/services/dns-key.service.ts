import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AccessService } from '../../access/services/access.service';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { onProviderKeyChanged } from '../../credentials/credentials-version';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { ScalewayDnsService } from '../../providers/implementations/scaleway/scaleway-dns.service';
import { ICredentialProvider } from '../../providers/interfaces/credential-provider.interface';
import { IDnsProvider } from '../../providers/interfaces/dns-provider.interface';
import { HetznerDnsService } from '../../providers/services/hetzner-dns.service';
import {
  dnsAccountKeyWarning,
  unreadableDnsKey,
} from '../../providers/utils/dns-key.util';
import { NoSavedKeyException } from '../../providers/utils/no-saved-key.exception';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { mergeClusterMetadata } from '../../infrastructure/clusters/utils/cluster-metadata-merge.util';
import {
  ConnectDnsKeyDto,
  DnsKeyChangeDto,
  DnsKeyClusterDto,
  DnsKeyStatusDto,
} from '../dto/dns-key.dto';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import { dnsWriteProblem } from '../utils/dns-write-check.util';
import { ClusterDnsZoneService } from './cluster-dns-zone.service';

type DnsKeyProvider = DnsProvider.HETZNER | DnsProvider.SCALEWAY;

const CLOUD: Record<DnsKeyProvider, CloudProvider> = {
  [DnsProvider.HETZNER]: CloudProvider.HETZNER,
  [DnsProvider.SCALEWAY]: CloudProvider.SCALEWAY,
};

const HOW_TO: Record<DnsKeyProvider, string> = {
  [DnsProvider.HETZNER]:
    'A Hetzner token reaches one project: move the zones to a project of their own, then create the token there with read and write access.',
  [DnsProvider.SCALEWAY]:
    'Give the key the DomainsDNSFullAccess permission on the project that holds the zones. Scaleway can take about five minutes to apply a new permission.',
};

/** Kept on a cluster while its copy of the key is older than the one in use. */
const pendingKey = (provider: DnsKeyProvider) => `dnsKeyPending_${provider}`;

const UNREADABLE = Symbol('unreadable');

function isDenied(err: unknown): boolean {
  const status = (err as { response?: { status?: number } })?.response?.status;
  return status === 401 || status === 403;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

@Injectable()
export class DnsKeyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DnsKeyService.name);
  private readonly retryDeleteAfterMs = 1000;
  private stopListening?: () => void;

  constructor(
    private readonly access: AccessService,
    @Inject('ICredentialProvider')
    private readonly credentials: ICredentialProvider,
    private readonly clusterZones: ClusterDnsZoneService,
    @InjectRepository(DnsZoneEntity)
    private readonly zones: Repository<DnsZoneEntity>,
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly assignments: Repository<ClusterDnsZoneEntity>,
    private readonly config: ConfigService,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
  ) {}

  onModuleInit(): void {
    this.stopListening = onProviderKeyChanged((provider) => {
      this.followAccountKey(provider).catch((err) =>
        this.logger.error(
          `Could not renew the DNS key after the ${provider} key changed: ${errorText(err)}`,
        ),
      );
    });
  }

  onModuleDestroy(): void {
    this.stopListening?.();
  }

  /** `seesNames` is false for a caller who may not see every cluster. */
  async status(
    dnsProvider: DnsProvider,
    seesNames: boolean,
  ): Promise<DnsKeyStatusDto> {
    const provider = this.supported(dnsProvider);
    const stale = await this.staleCopies(provider);
    const dns = await this.savedKey(provider, CredentialPurpose.DNS);
    const account = dns
      ? null
      : await this.savedKey(provider, CredentialPurpose.COMPUTE);
    const warnings: string[] = [];
    if (dns === UNREADABLE) warnings.push(unreadableDnsKey(provider));
    if (account) warnings.push(dnsAccountKeyWarning(provider));
    if (stale.length > 0) {
      warnings.push(
        `${stale.length} cluster(s) still hold an older ${provider} key for their certificates. ` +
          'Flui tries to renew it every few minutes. Do not revoke the old key before then.',
      );
    }
    let source: DnsKeyStatusDto['source'] = null;
    if (dns) source = 'dns';
    else if (account) source = 'account';
    return {
      provider,
      connected: !!dns,
      source,
      ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      staleClusters: stale.length,
      ...(seesNames ? { clusters: stale } : {}),
    };
  }

  async connect(
    dnsProvider: DnsProvider,
    dto: ConnectDnsKeyDto,
  ): Promise<DnsKeyChangeDto> {
    const provider = this.supported(dnsProvider);
    const key = this.secretOf(provider, dto);
    if (key === (await this.savedKey(provider, CredentialPurpose.COMPUTE))) {
      throw new BadRequestException(
        `This is the key Flui already uses for the whole ${provider} account. ${HOW_TO[provider]}`,
      );
    }
    const zones = await this.zonesInUse(provider);
    await this.tryOut(provider, key, zones);

    const { id } = await this.save(provider, dto, key);
    await this.access.deleteActiveProviderCredentials(
      CLOUD[provider],
      CredentialPurpose.DNS,
      id,
    );
    return {
      ...(await this.applied(provider)),
      ...(zones.length === 0
        ? {
            note: `Flui uses no zones at ${provider} yet, so it could only check that the key reads them, not that it writes to them.`,
          }
        : {}),
    };
  }

  async remove(dnsProvider: DnsProvider): Promise<DnsKeyChangeDto> {
    const provider = this.supported(dnsProvider);
    const dns = await this.savedKey(provider, CredentialPurpose.DNS);
    if (!dns) {
      throw new NotFoundException(
        `No key made for DNS is connected for ${provider}`,
      );
    }
    await this.assertNotNeeded(provider, dns);
    await this.access.deleteActiveProviderCredentials(
      CLOUD[provider],
      CredentialPurpose.DNS,
    );
    return this.applied(provider);
  }

  /** Tries again the clusters an earlier change of key did not reach. */
  async retryStaleCopies(): Promise<void> {
    for (const provider of Object.keys(CLOUD) as DnsKeyProvider[]) {
      const stale = await this.staleCopies(provider);
      if (stale.length === 0) continue;
      const renewed = await this.renewCopies(
        provider,
        stale.map((c) => c.id),
      );
      const reached = renewed.filter((c) => c.state !== 'failed');
      if (reached.length > 0) {
        this.logger.log(
          `Renewed the ${provider} DNS key on ${reached.map((c) => c.name).join(', ')}`,
        );
      }
    }
  }

  /** Renews the copies, and says how that went on each cluster. */
  private async applied(provider: DnsKeyProvider): Promise<DnsKeyChangeDto> {
    const clusters = await this.renewCopies(provider);
    return { ...(await this.status(provider, true)), clusters };
  }

  /** Clusters hold a copy of the account key where DNS has none of its own. */
  private async followAccountKey(cloud: CloudProvider): Promise<void> {
    const provider = (Object.keys(CLOUD) as DnsKeyProvider[]).find(
      (p) => CLOUD[p] === cloud,
    );
    if (!provider) return;
    if (await this.savedKey(provider, CredentialPurpose.DNS)) return;
    for (const cluster of await this.renewCopies(provider)) {
      if (cluster.state === 'failed') {
        this.logger.warn(
          `Cluster ${cluster.name} still holds the previous ${provider} key for its certificates: ${cluster.error}`,
        );
      }
    }
  }

  private async clustersServing(
    provider: DnsKeyProvider,
  ): Promise<ClusterEntity[]> {
    const rows = await this.assignments.find({
      where: { dnsZone: { dnsProvider: provider } },
      relations: ['cluster', 'dnsZone'],
    });
    const clusters = rows.flatMap((r) => (r.cluster ? [r.cluster] : []));
    return [...new Map(clusters.map((c) => [c.id, c])).values()];
  }

  private async staleCopies(
    provider: DnsKeyProvider,
  ): Promise<DnsKeyClusterDto[]> {
    return (await this.clustersServing(provider)).flatMap((cluster) => {
      const pending = cluster.metadata?.[pendingKey(provider)];
      if (!pending) return [];
      const { id, name } = cluster;
      return [{ id, name, state: 'failed' as const, error: pending.error }];
    });
  }

  private async renewCopies(
    provider: DnsKeyProvider,
    only?: string[],
  ): Promise<DnsKeyClusterDto[]> {
    const clusters = (await this.clustersServing(provider)).filter(
      (c) => !only || only.includes(c.id),
    );
    const remember = (id: string, error: string | null) =>
      mergeClusterMetadata(this.clusters, id, {
        [pendingKey(provider)]: error === null ? null : { error },
      });
    return Promise.all(
      clusters.map(async ({ id, name }): Promise<DnsKeyClusterDto> => {
        try {
          if (!only) await remember(id, 'Interrupted before it was renewed');
          const held = await this.clusterZones.refreshDnsKey(id, provider);
          await remember(id, null);
          return { id, name, state: held ? 'updated' : 'not_used' };
        } catch (err) {
          const error = errorText(err);
          await remember(id, error).catch(() => undefined);
          return { id, name, state: 'failed', error };
        }
      }),
    );
  }

  /** Sees the zones in use, and writes to them, before it replaces anything. */
  private async tryOut(
    provider: DnsKeyProvider,
    key: string,
    zones: Array<{ id: string; name: string }>,
  ): Promise<void> {
    let missing: string[];
    try {
      missing = await this.zonesMissingFor(provider, key);
    } catch (err) {
      throw new BadRequestException(
        `${provider} did not accept this key: ${errorText(err)}`,
      );
    }
    if (missing.length > 0) {
      throw new BadRequestException(
        `This key does not see zones Flui uses at ${provider}: ${missing.join(', ')}. ${HOW_TO[provider]}`,
      );
    }
    const dns = this.dnsWith(provider, key);
    const problems: string[] = [];
    for (const zone of zones) {
      const problem = await dnsWriteProblem(dns, zone, this.retryDeleteAfterMs);
      if (problem) problems.push(problem);
    }
    if (problems.length > 0) {
      throw new BadRequestException(
        `This key was tried on the zones Flui uses at ${provider}: ${problems.join('; ')}. ${HOW_TO[provider]}`,
      );
    }
  }

  /**
   * The DNS key may go when the account key sees every zone in use, or when
   * the provider says the DNS key itself is no longer valid.
   */
  private async assertNotNeeded(
    provider: DnsKeyProvider,
    dns: string | typeof UNREADABLE,
  ): Promise<void> {
    const inUse = await this.zonesInUse(provider);
    if (inUse.length === 0) return;
    const account = await this.savedKey(provider, CredentialPurpose.COMPUTE);
    let lost = [...new Set(inUse.map((zone) => zone.name))];
    let unanswered: unknown = null;
    if (account && account !== UNREADABLE) {
      try {
        lost = await this.zonesMissingFor(provider, account);
      } catch (err) {
        if (!isDenied(err)) unanswered = err;
      }
    }
    if (lost.length === 0) return;
    if (dns !== UNREADABLE) {
      try {
        await this.dnsWith(provider, dns).listZones();
      } catch (err) {
        if (isDenied(err)) return;
        unanswered = err;
      }
    }
    if (unanswered) {
      throw new BadRequestException(
        `Could not check at ${provider} whether the DNS key is still needed for ${lost.join(', ')}: ${errorText(unanswered)}. Nothing was removed. Try again later.`,
      );
    }
    throw new BadRequestException(
      `The account key does not see ${lost.join(', ')}: without the DNS key Flui could no longer write their records or renew their certificates. Replace it instead, or move the zones back to the project of the account key.`,
    );
  }

  private async zonesInUse(
    provider: DnsKeyProvider,
  ): Promise<Array<{ id: string; name: string }>> {
    const zones = (await this.zones.find()).flatMap((zone) => {
      const name = zone.providerZoneName ?? zone.zoneName;
      return [zone, ...(zone.replicas ?? [])]
        .filter((held) => held.dnsProvider === provider)
        .map((held) => ({ id: String(held.providerZoneId), name }));
    });
    return [...new Map(zones.map((zone) => [zone.id, zone])).values()];
  }

  private async zonesMissingFor(
    provider: DnsKeyProvider,
    key: string,
  ): Promise<string[]> {
    const zones = await this.dnsWith(provider, key).listZones();
    const seen = new Set(zones.map((z) => String(z.zoneId)));
    const missing = (await this.zonesInUse(provider))
      .filter((zone) => !seen.has(zone.id))
      .map((zone) => zone.name);
    return [...new Set(missing)];
  }

  private dnsWith(provider: DnsKeyProvider, key: string): IDnsProvider {
    const given = {
      getActiveApiToken: () => Promise.resolve(key),
    } as unknown as ICredentialProvider;
    return provider === DnsProvider.HETZNER
      ? new HetznerDnsService(this.config, given)
      : new ScalewayDnsService(given);
  }

  private async savedKey(
    provider: DnsKeyProvider,
    purpose: CredentialPurpose,
  ): Promise<string | typeof UNREADABLE | null> {
    try {
      return await this.credentials.getActiveApiToken(CLOUD[provider], purpose);
    } catch (err) {
      if (err instanceof NoSavedKeyException) return null;
      this.logger.warn(
        `The ${purpose} key saved for ${provider} cannot be read: ${errorText(err)}`,
      );
      return UNREADABLE;
    }
  }

  private secretOf(provider: DnsKeyProvider, dto: ConnectDnsKeyDto): string {
    if (provider === DnsProvider.HETZNER) {
      if (!dto.apiKey) {
        throw new BadRequestException('Hetzner needs an API token');
      }
      return dto.apiKey.trim();
    }
    if (!dto.accessKey || !dto.secretKey) {
      throw new BadRequestException(
        'Scaleway needs an access key ID and a secret key',
      );
    }
    return dto.secretKey.trim();
  }

  private async save(
    provider: DnsKeyProvider,
    dto: ConnectDnsKeyDto,
    key: string,
  ): Promise<{ id: string }> {
    const common = {
      provider: CLOUD[provider],
      label: `${provider} DNS`,
      notes: 'Used for DNS records and certificates only',
      purpose: CredentialPurpose.DNS,
    };
    if (provider === DnsProvider.HETZNER) {
      return this.access.createApiToken({ ...common, token: key });
    }
    return this.access.createAccessKeyPair({
      ...common,
      accessKey: dto.accessKey!.trim(),
      secretKey: key,
    });
  }

  private supported(provider: DnsProvider): DnsKeyProvider {
    if (provider in CLOUD) return provider as DnsKeyProvider;
    throw new BadRequestException(
      `Flui has no DNS at "${provider}". DNS keys are for: ${Object.keys(CLOUD).join(', ')}.`,
    );
  }
}
