import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash, randomBytes } from 'node:crypto';
import {
  ClusterEntity,
  ClusterStatus,
  isControlClusterType,
} from '../entities/cluster.entity';
import { ClusterNodeEntity, NodeType } from '../entities/cluster-node.entity';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { CacheService } from '../../../common/cache/cache.service';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import {
  byosInstallBaseUrl,
  byosInstallCommand,
  byosRemoteInstallCommand,
  renderDetachedInstall,
} from '../utils/byos-install.util';

const TOKEN_TTL_MS = 60 * 60 * 1000;
/** Longer than the creation waits for the command, shorter than a forgotten secret should live. */
const SCRIPT_TTL_SECONDS = 2 * 60 * 60;

interface MasterInstallToken {
  hash: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
}

interface ByosInstallState {
  preparedAt?: string;
  fetchedAt?: string;
}

export interface IssuedMasterInstall {
  command: string;
  remoteCommand: string | null;
  expiresAt: string;
  host: string | null;
  serverName: string;
}

export function byosMasterName(cluster: { name: string }): string {
  return `${cluster.name}-master`;
}

/**
 * The first machine of a workload cluster on the operator's own servers. Flui
 * cannot buy it and is never given a way in: the operator runs one command on
 * it, the machine fetches the same bootstrap a cloud server receives as
 * user-data, and from then on Flui reaches it with its own certificates, like
 * any other node.
 *
 * The bootstrap is prepared by the creation job and kept encrypted in the
 * cache, with an expiry, until the machine has fetched it: never on the node's
 * record, whose metadata the API returns. The token that fetches it is
 * single-use, short-lived and kept only as a hash.
 */
@Injectable()
export class ByosMasterInstallService {
  private readonly logger = new Logger(ByosMasterInstallService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    private readonly encryption: EncryptionService,
    private readonly cache: CacheService,
  ) {}

  async issue(clusterId: string): Promise<IssuedMasterInstall> {
    const cluster = await this.installable(clusterId);
    const base = byosInstallBaseUrl(process.env, null);
    if (!base) {
      throw new BadRequestException(
        'This installation does not know its own public address (API_BASE_URL), so the machine would have nowhere to fetch its installation from.',
      );
    }

    const raw = randomBytes(24).toString('base64url');
    const now = Date.now();
    const token: MasterInstallToken = {
      hash: this.hash(raw),
      createdAt: now,
      expiresAt: now + TOKEN_TTL_MS,
    };
    const meta = (cluster.metadata ?? {}) as Record<string, unknown>;
    const kept = (
      (meta.byosMasterTokens as MasterInstallToken[] | undefined) ?? []
    ).filter((t) => t.expiresAt > now && !t.usedAt);
    await this.clusters.update(cluster.id, {
      metadata: { ...meta, byosMasterTokens: [...kept, token] },
    });

    const url = `${base}/api/v1/infrastructure/clusters/${cluster.id}/byos-master/${raw}`;
    const command = byosInstallCommand(url, !!meta.acmeStaging);
    const host = this.hostOf(cluster);
    return {
      command,
      remoteCommand: host
        ? byosRemoteInstallCommand(command, host, this.userOf(cluster))
        : null,
      expiresAt: new Date(token.expiresAt).toISOString(),
      host,
      serverName: byosMasterName(cluster),
    };
  }

  /**
   * The script `curl … | sudo bash` runs. Refused with a 409, and the token
   * left unused, while the creation job has not prepared the bootstrap yet:
   * the command retries, so running it right after creating the cluster works.
   */
  async script(clusterId: string, raw: string): Promise<string> {
    const cluster = await this.installable(clusterId);
    const tokens =
      ((cluster.metadata as Record<string, unknown> | null)
        ?.byosMasterTokens as MasterInstallToken[] | undefined) ?? [];
    const index = tokens.findIndex((t) => t.hash === this.hash(raw));
    if (index < 0) throw new UnauthorizedException('Invalid install token');
    const token = tokens[index];
    if (token.usedAt) {
      throw new UnauthorizedException('Install token already used');
    }
    if (token.expiresAt <= Date.now()) {
      throw new UnauthorizedException('Install token expired');
    }

    const node = await this.master(cluster);
    const sealed = node
      ? await this.cache.get<string>(this.scriptKey(node.id))
      : undefined;
    if (!node || !sealed) {
      throw new ConflictException(
        'The installation for this machine is still being prepared. Try again in a few seconds.',
      );
    }

    tokens[index] = { ...token, usedAt: Date.now() };
    await this.clusters.update(cluster.id, {
      metadata: {
        ...(cluster.metadata as Record<string, unknown>),
        byosMasterTokens: tokens,
      },
    });
    await this.writeState(node, {
      ...this.stateOf(node),
      fetchedAt: new Date().toISOString(),
    });
    this.logger.log(`Install of ${node.serverName} fetched by its machine`);

    return renderDetachedInstall({
      script: this.encryption.decrypt(sealed),
      unit: 'flui-bootstrap',
      role: 'master',
    });
  }

  async prepare(node: ClusterNodeEntity, script: string): Promise<void> {
    await this.cache.set(
      this.scriptKey(node.id),
      this.encryption.encrypt(script),
      { ttl: SCRIPT_TTL_SECONDS },
    );
    await this.writeState(node, {
      ...this.stateOf(node),
      preparedAt: new Date().toISOString(),
    });
  }

  async fetched(nodeId: string): Promise<boolean> {
    const node = await this.nodes.findOne({ where: { id: nodeId } });
    return !!node && !!this.stateOf(node).fetchedAt;
  }

  /** The bootstrap carries the cluster's join token: it is not kept a moment longer than it is needed. */
  async forget(node: ClusterNodeEntity): Promise<void> {
    await this.cache.delete(this.scriptKey(node.id));
  }

  private scriptKey(nodeId: string): string {
    return `byos-master-install:${nodeId}`;
  }

  private async installable(clusterId: string): Promise<ClusterEntity> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);
    if (cluster.provider !== CloudProvider.BYOS) {
      throw new BadRequestException(
        'Only a cluster on your own servers is installed with a command; a provider builds its own machines.',
      );
    }
    if (isControlClusterType(cluster.clusterType)) {
      throw new BadRequestException(
        'A control cluster on your own server is installed with `flui env create --host`.',
      );
    }
    if (
      cluster.status !== ClusterStatus.CREATING &&
      cluster.status !== ClusterStatus.ERROR
    ) {
      throw new BadRequestException(
        `Cluster ${cluster.name} is ${cluster.status}: its first machine is already installed. Add more with \`flui node connect --cluster ${cluster.name}\`.`,
      );
    }
    return cluster;
  }

  private async master(
    cluster: ClusterEntity,
  ): Promise<ClusterNodeEntity | null> {
    return this.nodes.findOne({
      where: {
        clusterId: cluster.id,
        serverName: byosMasterName(cluster),
        nodeType: NodeType.MASTER,
      },
    });
  }

  private userOf(cluster: ClusterEntity): string | undefined {
    const byos = (cluster.metadata as { byos?: { user?: string } } | null)
      ?.byos;
    return byos?.user || undefined;
  }

  private hostOf(cluster: ClusterEntity): string | null {
    const byos = (cluster.metadata as { byos?: { host?: string } } | null)
      ?.byos;
    return byos?.host ?? null;
  }

  private stateOf(node: ClusterNodeEntity | null): ByosInstallState {
    return (
      ((node?.metadata as Record<string, unknown> | null)?.byosInstall as
        | ByosInstallState
        | undefined) ?? {}
    );
  }

  private async writeState(
    node: ClusterNodeEntity,
    state: ByosInstallState,
  ): Promise<void> {
    node.metadata = {
      ...(node.metadata as Record<string, unknown>),
      byosInstall: state,
    };
    await this.nodes.update(node.id, { metadata: node.metadata });
  }

  private hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }
}
