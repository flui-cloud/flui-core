import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { publicApiBaseUrl } from '../../config/public-urls';
import { ProviderCredentialsEntity } from '../access/entities/credentials.entity';
import {
  ClusterEntity,
  isControlClusterType,
} from '../infrastructure/clusters/entities/cluster.entity';
import { ProviderFactory } from '../providers/core/factories/provider.factory';
import { CloudProvider } from '../providers/enums/cloud-provider.enum';
import { namesToTry } from './tried-names.core';

const LIMIT_MS = 20_000;

/** The names a cluster must not lose when its name servers change. */
@Injectable()
export class TriedNamesService {
  private readonly logger = new Logger(TriedNamesService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly providers: ProviderFactory,
    @InjectRepository(ProviderCredentialsEntity)
    private readonly accounts: Repository<ProviderCredentialsEntity>,
  ) {}

  /**
   * Flui's own address everywhere. Where Flui itself runs, also the providers
   * it is connected to: it is the only one that speaks to them.
   */
  async of(cluster: Pick<ClusterEntity, 'clusterType'>): Promise<string[]> {
    const own = publicApiBaseUrl((key) => this.config.get<string>(key));
    return namesToTry([
      own,
      ...(isControlClusterType(cluster.clusterType)
        ? await this.ofProviders()
        : []),
    ]);
  }

  private async ofProviders(): Promise<string[]> {
    try {
      const saved = await this.accounts.find({ where: { isActive: true } });
      const all = [...new Set(saved.map((one) => one.provider))];
      return (await Promise.all(all.map((one) => this.hostsOf(one)))).flat();
    } catch (error) {
      this.logger.warn(
        `The connected providers could not be read: ${(error as Error).message}`,
      );
      return [];
    }
  }

  /** None when the provider does not say, or cannot be reached today either. */
  private async hostsOf(provider: CloudProvider): Promise<string[]> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), LIMIT_MS);
    });
    try {
      const said = await Promise.race([
        this.providers.getProvider(provider).testConnection(),
        late,
      ]);
      return said?.hosts ?? [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}
