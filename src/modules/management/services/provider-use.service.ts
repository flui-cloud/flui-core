import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { AccessService } from '../../access/services/access.service';
import { DnsZoneEntity } from '../../dns/entities/dns-zone.entity';
import { RegistryStorageEntity } from '../../flui-registry/entities/registry-storage.entity';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { MailConnectionEntity } from '../../mail/entities/mail-connection.entity';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';

/** What still works with the account key of a provider, and would stop without it. */
@Injectable()
export class ProviderUseService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(DnsZoneEntity)
    private readonly zones: Repository<DnsZoneEntity>,
    @InjectRepository(MailConnectionEntity)
    private readonly mail: Repository<MailConnectionEntity>,
    @InjectRepository(RegistryStorageEntity)
    private readonly images: Repository<RegistryStorageEntity>,
    private readonly access: AccessService,
  ) {}

  async assertNotNeeded(provider: CloudProvider, name: string): Promise<void> {
    const clusters = await this.clusters.find({
      where: {
        provider,
        status: Not(In([ClusterStatus.DELETED, ClusterStatus.LOST])),
      },
    });
    if (clusters.some((c) => c.clusterType === ClusterType.CONTROL)) {
      throw new ConflictException(
        `Flui itself runs on ${name} and needs its key. Replace the key instead.`,
      );
    }
    const uses = [
      ...named('cluster', clusters),
      ...named('domain', await this.domains(provider)),
      ...(await this.mailAndImages(provider)),
    ];
    if (uses.length === 0) return;
    throw new ConflictException(
      `Flui still needs the key of ${name} for ${uses.join(', ')}. Delete or move them first, or replace the key instead.`,
    );
  }

  /** Those Flui writes with the account key, for want of one made for them. */
  private async domains(provider: CloudProvider): Promise<{ name: string }[]> {
    const own = await this.access.getActiveCredentialMetadata(
      provider,
      CredentialPurpose.DNS,
    );
    if (own) return [];
    return (await this.zones.find())
      .filter((zone) =>
        [zone, ...(zone.replicas ?? [])].some(
          (held) => String(held.dnsProvider) === String(provider),
        ),
      )
      .map((zone) => ({ name: zone.zoneName }));
  }

  /** Mail sent with the account itself, and what Flui made there for its images. */
  private async mailAndImages(provider: CloudProvider): Promise<string[]> {
    const there = (kind: string) => kind.split(/[-_]/)[0] === String(provider);
    const [mail, images] = await Promise.all([
      this.mail.find(),
      this.images.find(),
    ]);
    const senders = mail
      .filter((m) => m.credentialSource !== 'inline' && there(m.provider))
      .map(({ label }) => ({ name: label }));
    const made = images.some(
      (i) =>
        there(i.provider) && Object.keys(i.providerResources ?? {}).length > 0,
    );
    return [
      ...named('mail connection', senders),
      ...(made ? ['the storage of the image registry'] : []),
    ];
  }
}

function named(what: string, all: { name: string }[]): string[] {
  if (all.length === 0) return [];
  const names = all.map(({ name }) => name).join(', ');
  return [`the ${what}${all.length > 1 ? 's' : ''} ${names}`];
}
