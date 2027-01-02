import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AccessService } from '../../access/services/access.service';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { onProviderKeyChanged } from '../../credentials/credentials-version';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { ICredentialProvider } from '../../providers/interfaces/credential-provider.interface';
import { SavedCredentials } from '../../providers/module-host/module-connection';
import { unreadableDnsKey } from '../../providers/utils/dns-key.util';
import { NoSavedKeyException } from '../../providers/utils/no-saved-key.exception';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { mergeClusterMetadata } from '../../infrastructure/clusters/utils/cluster-metadata-merge.util';
import {
  ConnectDnsKeyDto,
  DnsKeyChangeDto,
  DnsKeyClusterDto,
  DnsKeyFormDto,
  DnsKeyStatusDto,
} from '../dto/dns-key.dto';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import {
  dnsWriteProblem,
  isDenied,
  onceAccepted,
} from '../utils/dns-write-check.util';
import { ClusterDnsZoneService } from './cluster-dns-zone.service';
import {
  DnsKeyProfile,
  DnsKeyProfiles,
  keyGiven,
  sameKey,
} from './dns-key-profiles';
import { errorText } from '../../shared/utils/error.util';
import { isBetaDns } from '../../providers/core/known-dns-providers';

/** Kept on a cluster while its copy of the key is older than the one in use. */
const pendingKey = ({ provider }: DnsKeyProfile) => `dnsKeyPending_${provider}`;

const UNREADABLE = Symbol('unreadable');
type SavedKey = SavedCredentials | typeof UNREADABLE;

@Injectable()
export class DnsKeyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DnsKeyService.name);
  private readonly retryDeleteAfterMs = 1000;
  private readonly askAgainAfterMs = 2000;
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
    private readonly profiles: DnsKeyProfiles,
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
    const profile = this.profiles.of(dnsProvider);
    const stale = await this.staleCopies(profile);
    const dns = await this.savedKey(profile, CredentialPurpose.DNS);
    const account = dns
      ? null
      : await this.savedKey(profile, CredentialPurpose.COMPUTE);
    const warnings: string[] = [];
    if (dns === UNREADABLE) warnings.push(unreadableDnsKey(profile.provider));
    if (account) warnings.push(profile.accountKeyWarning);
    if (stale.length > 0) {
      warnings.push(
        `${stale.length} cluster(s) still hold an older ${profile.name} key for their certificates. ` +
          'Flui tries to renew it every few minutes. Do not revoke the old key before then.',
      );
    }
    let source: DnsKeyStatusDto['source'] = null;
    if (dns) source = 'dns';
    else if (account) source = 'account';
    return {
      provider: profile.provider,
      ...(isBetaDns(profile.provider) ? { beta: true } : {}),
      connected: !!dns,
      source,
      ...(profile.keyRequired ? { required: true } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      staleClusters: stale.length,
      ...(seesNames ? { clusters: stale } : {}),
    };
  }

  /** What a person is asked for, and how to make it at the provider. */
  form(dnsProvider: DnsProvider): DnsKeyFormDto {
    const { provider, name, fields, guide, settlesInMs } =
      this.profiles.of(dnsProvider);
    return {
      provider,
      ...(isBetaDns(provider) ? { beta: true } : {}),
      name,
      fields,
      ...(settlesInMs ? { settlesInSeconds: settlesInMs / 1000 } : {}),
      ...(guide ? { guide } : {}),
    };
  }

  async connect(
    dnsProvider: DnsProvider,
    dto: ConnectDnsKeyDto,
  ): Promise<DnsKeyChangeDto> {
    const profile = this.profiles.of(dnsProvider);
    const { fields, ...named } = dto;
    const key = keyGiven(profile, { ...named, ...fields });
    const account = await this.savedKey(profile, CredentialPurpose.COMPUTE);
    if (account && account !== UNREADABLE && sameKey(profile, key, account)) {
      throw new BadRequestException(
        `This is the key Flui already uses for the whole ${profile.name} account. ${profile.howTo}`,
      );
    }
    const zones = await this.zonesInUse(profile);
    await this.tryOut(profile, key, zones);

    const { id } = await profile.save(this.access, key);
    await this.access.deleteActiveProviderCredentials(
      profile.cloud,
      CredentialPurpose.DNS,
      id,
    );
    return {
      ...(await this.applied(profile)),
      ...(zones.length === 0
        ? {
            note: `Flui uses no zones at ${profile.name} yet, so it could only check that the key reads them, not that it writes to them.`,
          }
        : {}),
    };
  }

  async remove(dnsProvider: DnsProvider): Promise<DnsKeyChangeDto> {
    const profile = this.profiles.of(dnsProvider);
    const dns = await this.savedKey(profile, CredentialPurpose.DNS);
    if (!dns) {
      throw new NotFoundException(
        `No key made for DNS is connected for ${profile.name}`,
      );
    }
    await this.assertNotNeeded(profile, dns);
    await this.access.deleteActiveProviderCredentials(
      profile.cloud,
      CredentialPurpose.DNS,
    );
    return this.applied(profile);
  }

  /** Tries again the clusters an earlier change of key did not reach. */
  async retryStaleCopies(): Promise<void> {
    for (const profile of this.profiles.all()) {
      const stale = await this.staleCopies(profile);
      if (stale.length === 0) continue;
      const renewed = await this.renewCopies(
        profile,
        stale.map((c) => c.id),
      );
      const reached = renewed.filter((c) => c.state !== 'failed');
      if (reached.length > 0) {
        this.logger.log(
          `Renewed the ${profile.name} DNS key on ${reached.map((c) => c.name).join(', ')}`,
        );
      }
    }
  }

  /** Renews the copies, and says how that went on each cluster. */
  private async applied(profile: DnsKeyProfile): Promise<DnsKeyChangeDto> {
    const clusters = await this.renewCopies(profile);
    return { ...(await this.status(profile.provider, true)), clusters };
  }

  /** Clusters hold a copy of the account key where DNS has none of its own. */
  private async followAccountKey(cloud: CloudProvider): Promise<void> {
    const profile = this.profiles.ofCloud(cloud);
    if (!profile) return;
    if (await this.savedKey(profile, CredentialPurpose.DNS)) return;
    for (const cluster of await this.renewCopies(profile)) {
      if (cluster.state === 'failed') {
        this.logger.warn(
          `Cluster ${cluster.name} still holds the previous ${profile.name} key for its certificates: ${cluster.error}`,
        );
      }
    }
  }

  private async clustersServing(
    profile: DnsKeyProfile,
  ): Promise<ClusterEntity[]> {
    const rows = await this.assignments.find({
      where: { dnsZone: { dnsProvider: profile.provider } },
      relations: ['cluster', 'dnsZone'],
    });
    const clusters = rows.flatMap((r) => (r.cluster ? [r.cluster] : []));
    return [...new Map(clusters.map((c) => [c.id, c])).values()];
  }

  private async staleCopies(
    profile: DnsKeyProfile,
  ): Promise<DnsKeyClusterDto[]> {
    return (await this.clustersServing(profile)).flatMap((cluster) => {
      const pending = cluster.metadata?.[pendingKey(profile)];
      if (!pending) return [];
      const { id, name } = cluster;
      return [{ id, name, state: 'failed' as const, error: pending.error }];
    });
  }

  private async renewCopies(
    profile: DnsKeyProfile,
    only?: string[],
  ): Promise<DnsKeyClusterDto[]> {
    const clusters = (await this.clustersServing(profile)).filter(
      (c) => !only || only.includes(c.id),
    );
    const remember = (id: string, error: string | null) =>
      mergeClusterMetadata(this.clusters, id, {
        [pendingKey(profile)]: error === null ? null : { error },
      });
    return Promise.all(
      clusters.map(async ({ id, name }): Promise<DnsKeyClusterDto> => {
        try {
          if (!only) await remember(id, 'Interrupted before it was renewed');
          const held = await this.clusterZones.refreshDnsKey(
            id,
            profile.provider,
          );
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
    profile: DnsKeyProfile,
    key: SavedCredentials,
    zones: Array<{ id: string; name: string }>,
  ): Promise<void> {
    const until = Date.now() + profile.settlesInMs;
    let missing: string[];
    try {
      missing = await onceAccepted(until, this.askAgainAfterMs, () =>
        this.zonesMissingFor(profile, key),
      );
    } catch (err) {
      throw new BadRequestException(
        `${profile.name} did not accept this key: ${errorText(err)}`,
      );
    }
    if (missing.length > 0) {
      throw new BadRequestException(
        `This key does not see zones Flui uses at ${profile.name}: ${missing.join(', ')}. ${profile.howTo}`,
      );
    }
    const dns = profile.dnsWith(key);
    const problems: string[] = [];
    for (const zone of zones) {
      const problem = await dnsWriteProblem(
        dns,
        zone,
        this.retryDeleteAfterMs,
        until,
      );
      if (problem) problems.push(problem);
    }
    if (problems.length > 0) {
      throw new BadRequestException(
        `This key was tried on the zones Flui uses at ${profile.name}: ${problems.join('; ')}. ${profile.howTo}`,
      );
    }
  }

  /**
   * The DNS key may go when the account key sees every zone in use, or when
   * the provider says the DNS key itself is no longer valid.
   */
  private async assertNotNeeded(
    profile: DnsKeyProfile,
    dns: SavedKey,
  ): Promise<void> {
    const inUse = await this.zonesInUse(profile);
    if (inUse.length === 0) return;
    const account = await this.savedKey(profile, CredentialPurpose.COMPUTE);
    let lost = [...new Set(inUse.map((zone) => zone.name))];
    let unanswered: unknown = null;
    if (account && account !== UNREADABLE) {
      try {
        lost = await this.zonesMissingFor(profile, account);
      } catch (err) {
        if (!isDenied(err)) unanswered = err;
      }
    }
    if (lost.length === 0) return;
    if (dns !== UNREADABLE) {
      try {
        await profile.dnsWith(dns).listZones();
      } catch (err) {
        if (isDenied(err)) return;
        unanswered = err;
      }
    }
    if (unanswered) {
      throw new BadRequestException(
        `Could not check at ${profile.name} whether the DNS key is still needed for ${lost.join(', ')}: ${errorText(unanswered)}. Nothing was removed. Try again later.`,
      );
    }
    throw new BadRequestException(
      profile.keyRequired
        ? `Flui needs this key for ${lost.join(', ')}: without it nothing could write their records or renew their certificates. Replace it instead.`
        : `The account key does not see ${lost.join(', ')}: without the DNS key Flui could no longer write their records or renew their certificates. Replace it instead, or move the zones back to the project of the account key.`,
    );
  }

  private async zonesInUse(
    profile: DnsKeyProfile,
  ): Promise<Array<{ id: string; name: string }>> {
    const zones = (await this.zones.find()).flatMap((zone) => {
      const name = zone.providerZoneName ?? zone.zoneName;
      return [zone, ...(zone.replicas ?? [])]
        .filter((held) => held.dnsProvider === profile.provider)
        .map((held) => ({ id: String(held.providerZoneId), name }));
    });
    return [...new Map(zones.map((zone) => [zone.id, zone])).values()];
  }

  private async zonesMissingFor(
    profile: DnsKeyProfile,
    key: SavedCredentials,
  ): Promise<string[]> {
    const zones = await profile.dnsWith(key).listZones();
    const seen = new Set(zones.map((z) => String(z.zoneId)));
    const missing = (await this.zonesInUse(profile))
      .filter((zone) => !seen.has(zone.id))
      .map((zone) => zone.name);
    return [...new Set(missing)];
  }

  private async savedKey(
    profile: DnsKeyProfile,
    purpose: CredentialPurpose,
  ): Promise<SavedKey | null> {
    try {
      return await profile.saved(this.credentials, purpose);
    } catch (err) {
      if (err instanceof NoSavedKeyException) return null;
      this.logger.warn(
        `The ${purpose} key saved for ${profile.provider} cannot be read: ${errorText(err)}`,
      );
      return UNREADABLE;
    }
  }
}
