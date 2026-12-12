import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import {
  ClusterNodeEntity,
  NodeStatus,
  NodeType,
} from '../infrastructure/clusters/entities/cluster-node.entity';
import { HostCommandService } from '../providers/core/host/host-command.service';
import {
  HostTarget,
  deriveNodeHostTarget,
} from '../providers/core/host/host-targets';
import { CloudProvider } from '../providers/enums/cloud-provider.enum';
import {
  PublicKeyRejected,
  isSafeUser,
  sshFromOf,
  keyLineOf,
  parsePublicKey,
  parseSshRead,
  sshProblemOf,
} from './ssh-access.core';
import {
  SSH_MARK,
  SSH_REVERT_AFTER_SECONDS,
  sshAddKeyScript,
  sshConfirmScript,
  sshPasswordOffScript,
  sshPasswordRestoreScript,
  sshReadScript,
} from './ssh-access.scripts';
import {
  SshAccessChangeDto,
  SshAccessChangeNodeDto,
  SshAccessNodeDto,
  SshAccessViewDto,
} from './ssh-access.dto';

const READ_TIMEOUT_MS = 20_000;
const CHANGE_TIMEOUT_MS = 45_000;

interface NodeTarget {
  node: ClusterNodeEntity;
  target?: HostTarget;
}

export interface PasswordOffConsent {
  /** Off even where no personal key is accepted: the provider console is enough. */
  withoutPersonalKey?: boolean;
  /** Off even where no personal key has logged in yet. */
  withoutTriedKey?: boolean;
}

const addressOf = (target?: HostTarget) =>
  target ? { address: target.host, port: target.port, user: target.user } : {};

function overall(nodes: SshAccessNodeDto[]): SshAccessViewDto['passwordLogin'] {
  const read = nodes.filter((n) => n.passwordLogin !== 'unknown');
  if (!read.length) return 'unknown';
  if (read.every((n) => n.passwordLogin === 'off')) {
    return read.length === nodes.length ? 'off' : 'mixed';
  }
  return read.every((n) => n.passwordLogin === 'on') ? 'on' : 'mixed';
}

/**
 * The SSH door of a cluster's servers as the person holds it: whether a
 * password opens it, which personal keys do, and the two changes Flui makes
 * only when asked — adding a key, and turning password login off. Flui's own
 * way in is its certificate, which neither change touches.
 */
@Injectable()
export class SshAccessService {
  private readonly logger = new Logger(SshAccessService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly hostCommand: HostCommandService,
  ) {}

  async view(clusterId: string): Promise<SshAccessViewDto> {
    const cluster = await this.clusterOf(clusterId);
    const ownServers = cluster.provider === CloudProvider.BYOS;
    const nodes = await Promise.all(
      this.targetsOf(cluster).map((t) => this.readNode(t, ownServers)),
    );
    return {
      clusterId: cluster.id,
      ownServers,
      passwordLogin: overall(nodes),
      withoutPersonalKey: nodes
        .filter((n) => n.reachable && !n.personalKeys.some((k) => k.usable))
        .map((n) => n.name),
      keyNotTried: nodes
        .filter((n) => {
          const usable = n.personalKeys.filter((k) => k.usable);
          return (
            n.sshFrom === 'everyone' &&
            usable.length > 0 &&
            !usable.some((k) => k.lastLogin)
          );
        })
        .map((n) => n.name),
      nodes,
    };
  }

  async addKey(
    clusterId: string,
    publicKey: string,
  ): Promise<SshAccessChangeDto> {
    let key: ReturnType<typeof parsePublicKey>;
    try {
      key = parsePublicKey(publicKey);
    } catch (error) {
      if (error instanceof PublicKeyRejected) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    const cluster = await this.clusterOf(clusterId);
    const line = keyLineOf(key);
    const match = `${key.type} ${key.blob}`;
    const nodes: SshAccessChangeNodeDto[] = [];
    for (const t of this.targetsOf(cluster)) {
      nodes.push(
        await this.change(t, (target) =>
          sshAddKeyScript(target.user, line, match),
        ),
      );
    }
    this.logger.log(
      `[ssh-access] ${cluster.name}: key ${key.fingerprint} added on ${nodes.filter((n) => n.outcome === 'changed').length} server(s)`,
    );
    return { fingerprint: key.fingerprint, nodes };
  }

  async setPasswordLogin(
    clusterId: string,
    allowed: boolean,
    consent: PasswordOffConsent = {},
  ): Promise<SshAccessChangeDto> {
    const cluster = await this.clusterOf(clusterId);
    if (!allowed && !consent.withoutPersonalKey) {
      const view = await this.view(clusterId);
      const bare = view.withoutPersonalKey;
      if (bare.length) {
        throw new BadRequestException(
          `${bare.join(', ')} accept${bare.length === 1 ? 's' : ''} no personal key. Add yours first, or confirm that the provider’s console is enough to get in when Flui cannot reach the server.`,
        );
      }
      const untried = view.keyNotTried;
      if (untried.length && !consent.withoutTriedKey) {
        throw new BadRequestException(
          `No personal key has logged in to ${untried.join(', ')} yet. Log in once with yours, refusing passwords on your side (ssh -o PreferredAuthentications=publickey), so Flui sees that it works; or confirm turning passwords off without trying it.`,
        );
      }
    }
    const nodes: SshAccessChangeNodeDto[] = [];
    for (const t of this.targetsOf(cluster)) {
      nodes.push(
        allowed
          ? await this.change(t, () => sshPasswordRestoreScript())
          : await this.turnPasswordOff(t),
      );
    }
    this.logger.log(
      `[ssh-access] ${cluster.name}: password login ${allowed ? 'back to each server’s own setting' : 'off'} on ${nodes.filter((n) => n.outcome === 'changed').length} server(s)`,
    );
    return { nodes };
  }

  private async clusterOf(clusterId: string): Promise<ClusterEntity> {
    const cluster = await this.clusters.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);
    return cluster;
  }

  private targetsOf(cluster: ClusterEntity): NodeTarget[] {
    return (cluster.nodes ?? [])
      .filter((n) => n.status !== NodeStatus.DELETING)
      .sort(
        (a, b) =>
          Number(b.nodeType === NodeType.MASTER) -
            Number(a.nodeType === NodeType.MASTER) ||
          a.serverName.localeCompare(b.serverName),
      )
      .map((node) => ({ node, target: deriveNodeHostTarget(cluster, node) }));
  }

  private unreadable(
    node: ClusterNodeEntity,
    problem: string,
    target?: HostTarget,
  ): SshAccessNodeDto {
    return {
      name: node.serverName,
      nodeId: node.id,
      ...addressOf(target),
      reachable: false,
      problem,
      passwordLogin: 'unknown',
      rootLogin: 'unknown',
      fluiRule: false,
      personalKeys: [],
    };
  }

  private async readNode(
    { node, target }: NodeTarget,
    ownServers: boolean,
  ): Promise<SshAccessNodeDto> {
    const name = node.serverName;
    if (!target) {
      return this.unreadable(node, 'Flui has no address for this server.');
    }
    if (!isSafeUser(target.user)) {
      return this.unreadable(
        node,
        'Flui does not recognise the login account set for this server.',
      );
    }
    const where = addressOf(target);
    let out: string;
    try {
      out = await this.hostCommand.run(target, sshReadScript(target.user), {
        timeoutMs: READ_TIMEOUT_MS,
      });
    } catch {
      return this.unreadable(
        node,
        'Flui could not reach this server over SSH.',
        target,
      );
    }
    const state = parseSshRead(out);
    if (!state) {
      return this.unreadable(node, sshProblemOf(out, target.user), target);
    }
    const sshFrom = sshFromOf(ownServers, state.throughControl);
    return {
      name,
      nodeId: node.id,
      ...where,
      reachable: true,
      passwordLogin: state.passwordLogin,
      rootLogin: state.rootLogin,
      fluiRule: state.fluiRule,
      personalKeys: state.keys.map(
        ({ type, fingerprint, comment, usable, lastLogin }) => ({
          type,
          fingerprint,
          ...(comment ? { comment } : {}),
          usable,
          ...(lastLogin ? { lastLogin } : {}),
        }),
      ),
      ...(sshFrom ? { sshFrom } : {}),
    };
  }

  private async change(
    { node, target }: NodeTarget,
    script: (target: HostTarget) => string,
  ): Promise<SshAccessChangeNodeDto> {
    const name = node.serverName;
    if (!target || !isSafeUser(target.user)) {
      return {
        name,
        outcome: 'failed',
        problem: 'Flui has no way to reach this server.',
      };
    }
    try {
      const out = await this.hostCommand.run(target, script(target), {
        timeoutMs: CHANGE_TIMEOUT_MS,
      });
      if (out.includes(SSH_MARK.done)) {
        return {
          name,
          outcome: out.includes(SSH_MARK.applied) ? 'changed' : 'unchanged',
        };
      }
      return {
        name,
        outcome: 'failed',
        problem: sshProblemOf(out, target.user),
      };
    } catch {
      return {
        name,
        outcome: 'failed',
        problem: 'Flui could not reach this server over SSH.',
      };
    }
  }

  /**
   * The server undoes the change on its own unless Flui gets back in over a
   * new connection, so a setting that locked Flui out does not stay.
   */
  private async turnPasswordOff(
    t: NodeTarget,
  ): Promise<SshAccessChangeNodeDto> {
    const result = await this.change(t, () => sshPasswordOffScript());
    if (result.outcome !== 'changed' || !t.target) return result;
    const minutes = Math.round(SSH_REVERT_AFTER_SECONDS / 60);
    try {
      const out = await this.hostCommand.run(t.target, sshConfirmScript(), {
        timeoutMs: READ_TIMEOUT_MS,
      });
      if (out.includes(SSH_MARK.confirmed)) return result;
      return {
        name: result.name,
        outcome: 'failed',
        problem: out.includes(SSH_MARK.reverted)
          ? 'Flui did not get back in before the automatic undo, so the server put its previous setting back.'
          : sshProblemOf(out, t.target.user),
      };
    } catch {
      return {
        name: result.name,
        outcome: 'failed',
        problem: `Flui could not log in again after the change, so the server puts its previous setting back within ${minutes} minutes.`,
      };
    }
  }
}
