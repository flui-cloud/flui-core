import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { MasterAccessService } from '../../platform-updates/services/master-access.service';
import { ManifestMasterService } from '../../platform-updates/services/manifest-master.service';
import { SUC_NAMESPACE } from '../../platform-updates/utils/k3s-plans.util';
import { CAManagerService } from '../services/ca-manager.service';
import { HostCommandService } from '../../providers/core/host/host-command.service';
import { deriveHostTargets } from '../../providers/core/host/host-targets';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import {
  CA_TRUST_PLAN,
  SSH_TRUST_MARKER,
  TrustJobView,
  sshTrustScript,
  trustManifest,
  trustProgress,
  trustVersion,
} from './ca-trust.core';
import {
  CaRotationPhase,
  CaRotationState,
  ClusterTrust,
  everyNodeTrusts,
  nextPhase,
  normalizePublicKey,
  trustedKeys,
} from './ca-rotation.core';

const run = promisify(execFile);

/** One change of every node's trusted CA file, by Plan or over SSH. */
export interface TrustChange {
  version: string;
  manifest: () => string;
  sshScript: () => string;
  /** Signs the certificate for servers reached over SSH, when not the installation's CA. */
  caPrivateKey?: string;
}

const API_NAMESPACE = 'flui-system';
const SECRETS = 'flui-secrets';
const SECRETS_MANIFEST = '00-secrets.yaml';

const STEP: Record<CaRotationPhase, OperationStep> = {
  'trust-both': OperationStep.SSH_CA_TRUST_BOTH,
  ready: OperationStep.SSH_CA_AWAIT_PROMOTION,
  promoted: OperationStep.SSH_CA_PROMOTE,
  'trust-new': OperationStep.SSH_CA_TRUST_NEW,
  done: OperationStep.SSH_CA_TRUST_NEW,
  cancelled: OperationStep.SSH_CA_TRUST_BOTH,
};

const PROGRESS: Record<CaRotationPhase, number> = {
  'trust-both': 20,
  ready: 45,
  promoted: 60,
  'trust-new': 80,
  done: 100,
  cancelled: 100,
};

function stateOf(op: InfrastructureOperationEntity): CaRotationState {
  return (op.metadata as { rotation: CaRotationState }).rotation;
}

/**
 * Rotates the installation's SSH CA as an operation that survives a restart of
 * the API, including the one its own promotion causes. The CLI holds the new
 * private key until every node trusts the new public key; only then does it
 * hand it over and Flui start signing with it.
 */
@Injectable()
export class CaRotationService {
  private readonly logger = new Logger(CaRotationService.name);
  private running = false;

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
    private readonly kube: KubernetesService,
    private readonly ca: CAManagerService,
    private readonly masters: MasterAccessService,
    private readonly master: ManifestMasterService,
    private readonly hosts: HostCommandService,
  ) {}

  /** The rotation under way, or the last one when none is. */
  async current(): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: { operationType: OperationType.ROTATE_SSH_CA },
      order: { createdAt: 'DESC' },
    });
  }

  async start(
    publicKey: string,
    userId?: string,
  ): Promise<InfrastructureOperationEntity> {
    const next = normalizePublicKey(publicKey);
    if (!next) {
      throw new BadRequestException(
        'The new CA key must be one OpenSSH public key line.',
      );
    }
    const current = normalizePublicKey(
      await this.ca.getCAPublicKey().catch(() => ''),
    );
    if (!current) {
      throw new BadRequestException(
        'This installation has no SSH CA to rotate: its nodes were set up without one.',
      );
    }
    if (current === next) {
      throw new BadRequestException(
        'The new CA key is the one already in use.',
      );
    }
    if (await this.active()) {
      throw new ConflictException(
        'A rotation of the SSH CA is already under way.',
      );
    }
    if (await this.handoverUnderWay()) {
      throw new ConflictException(
        'The SSH CA is being handed over to this installation after a rebuild: rotate it once that is done (flui env hand-over-ssh-ca).',
      );
    }
    const state: CaRotationState = {
      phase: 'trust-both',
      oldPublicKey: current,
      newPublicKey: next,
      clusters: {},
    };
    const saved = await this.operations.save(
      this.operations.create({
        operationType: OperationType.ROTATE_SSH_CA,
        status: OperationStatus.IN_PROGRESS,
        resourceType: 'installation',
        resourceName: 'SSH CA',
        resourceId: 'ssh-ca',
        userId,
        startedAt: new Date(),
        totalSteps: 4,
        currentStepIndex: 0,
        currentStepProgress: 0,
        progress: PROGRESS['trust-both'],
        currentStep: STEP['trust-both'],
        metadata: { rotation: state } as never,
      }),
    );
    void this.tick();
    return saved;
  }

  @Cron(process.env.FLUI_CA_ROTATION_CRON || '* * * * *')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.advance(new Date());
    } catch (error) {
      this.logger.warn(
        `SSH CA rotation did not advance: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }

  async advance(now: Date): Promise<void> {
    const op = await this.active();
    if (!op) return;
    const state = stateOf(op);
    if (['trust-both', 'trust-new', 'cancelled'].includes(state.phase)) {
      state.clusters = await this.spreadTrust(
        trustedKeys(state),
        state.clusters,
      );
    }
    if (state.phase === 'cancelled') {
      if (everyNodeTrusts(state)) {
        await this.finish(op, state, OperationStatus.CANCELLED);
      } else {
        await this.record(op, state);
      }
      return;
    }
    state.phase = nextPhase(state, now);
    if (state.phase === 'done') {
      await this.finish(op, state, OperationStatus.COMPLETED);
      return;
    }
    await this.record(op, state);
  }

  /**
   * Hands Flui the new private key once every node trusts both, and moves every
   * copy of the CA the platform keeps to it: the secret the API reads, the file
   * K3s re-applies that secret from, and the database row. The API restarts to
   * read it; the operation goes on from where it was.
   */
  async promote(
    operationId: string,
    privateKey: string,
  ): Promise<InfrastructureOperationEntity> {
    const op = await this.active();
    if (op?.id !== operationId) {
      throw new NotFoundException('No rotation of the SSH CA is waiting.');
    }
    const state = stateOf(op);
    if (state.phase !== 'ready') {
      throw new ConflictException(
        `The rotation is at "${state.phase}": the new key is handed over only once every node trusts it.`,
      );
    }
    const derived = normalizePublicKey(await publicKeyOf(privateKey));
    if (derived !== state.newPublicKey) {
      throw new BadRequestException(
        'This private key does not belong to the new CA the rotation started with.',
      );
    }
    const pub = state.newPublicKey;
    const control = await this.masters.controlMaster();
    await this.kube.patchSecret(control.kubeconfig, API_NAMESPACE, SECRETS, {
      SSH_CA_PRIVATE_KEY: privateKey,
      SSH_CA_PUBLIC_KEY: pub,
      FLUI_CA_PUBLIC_KEY: pub,
    });
    await this.master.replaceSecretValues(
      control.kubeconfig,
      control.node,
      SECRETS_MANIFEST,
      {
        SSH_CA_PRIVATE_KEY: Buffer.from(privateKey, 'utf8').toString('base64'),
        SSH_CA_PUBLIC_KEY: pub,
        FLUI_CA_PUBLIC_KEY: pub,
      },
    );
    const active = await this.ca.getActiveCA();
    if (!active || normalizePublicKey(active.publicKey) !== pub) {
      await this.ca.registerExternalCA(pub, {
        name: `cli-ca-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`,
        replace: true,
        privateKey,
        forgetReplacedPrivateKey: true,
        metadata: { rotation: op.id },
      });
    }
    process.env.SSH_CA_PRIVATE_KEY = privateKey;
    process.env.SSH_CA_PUBLIC_KEY = pub;
    state.phase = 'promoted';
    state.promotedAt = new Date().toISOString();
    const saved = await this.record(op, state);
    await this.kube.restartWorkload(
      control.kubeconfig,
      'Deployment',
      API_NAMESPACE,
      'flui-api',
    );
    return saved;
  }

  /** Before the promotion only: every node goes back to trusting the old key alone. */
  async cancel(operationId: string): Promise<InfrastructureOperationEntity> {
    const op = await this.active();
    if (op?.id !== operationId) {
      throw new NotFoundException('No rotation of the SSH CA is under way.');
    }
    const state = stateOf(op);
    if (state.phase !== 'trust-both' && state.phase !== 'ready') {
      throw new ConflictException(
        'The new key already signs: the rotation can only be finished now.',
      );
    }
    state.phase = 'cancelled';
    return this.record(op, state);
  }

  private async handoverUnderWay(): Promise<boolean> {
    const found = await this.operations.findOne({
      where: {
        operationType: OperationType.HAND_OVER_SSH_CA,
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
    });
    return !!found;
  }

  private active(): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: {
        operationType: OperationType.ROTATE_SSH_CA,
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
      order: { createdAt: 'DESC' },
    });
  }

  private spreadTrust(
    keys: string[],
    previous: Record<string, ClusterTrust>,
  ): Promise<Record<string, ClusterTrust>> {
    return this.spread(
      {
        version: trustVersion(keys),
        manifest: () => trustManifest(keys),
        sshScript: () => sshTrustScript(keys),
      },
      previous,
    );
  }

  /** Every ready cluster gets the change; each node's progress is read back. */
  async spread(
    change: TrustChange,
    previous: Record<string, ClusterTrust>,
  ): Promise<Record<string, ClusterTrust>> {
    const { version } = change;
    const clusters = await this.clusters.find({
      where: { status: ClusterStatus.READY },
      relations: ['nodes'],
    });
    const out: Record<string, ClusterTrust> = {};
    for (const cluster of clusters) {
      const before = previous[cluster.id];
      const seen = before?.version === version ? before.done : [];
      const blank = { version, done: seen, pending: [], failed: [] };
      if (cluster.provider === CloudProvider.BYOS) {
        out[cluster.id] = await this.spreadOverSsh(cluster, change, seen);
        continue;
      }
      if (!cluster.kubeconfigEncrypted) {
        out[cluster.id] = {
          ...blank,
          unreachable: 'No kubeconfig is recorded.',
        };
        continue;
      }
      try {
        const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
        if (before?.version !== version) {
          await this.kube.applyManifest(kubeconfig, change.manifest());
        }
        const nodes = (await this.kube.listNodes(kubeconfig))
          .map((n) => n.metadata?.name ?? '')
          .filter(Boolean);
        const jobs = await this.trustJobs(kubeconfig);
        out[cluster.id] = {
          version,
          ...trustProgress(nodes, jobs, version, seen),
        };
      } catch (error) {
        out[cluster.id] = {
          ...blank,
          unreachable: `Could not reach the cluster: ${(error as Error).message}`,
        };
      }
    }
    return out;
  }

  /**
   * Servers the customer brings run no plan Flui installs on its own; they are
   * reached over SSH with a certificate the old key signs, which they still
   * trust, one at a time.
   */
  private async spreadOverSsh(
    cluster: ClusterEntity,
    change: TrustChange,
    seen: string[],
  ): Promise<ClusterTrust> {
    const { version } = change;
    const done = [...seen];
    const failed: string[] = [];
    for (const target of deriveHostTargets(cluster)) {
      if (done.includes(target.host)) continue;
      try {
        await (change.caPrivateKey
          ? this.hosts.apply(target, change.sshScript(), SSH_TRUST_MARKER, {
              caPrivateKey: change.caPrivateKey,
            })
          : this.hosts.apply(target, change.sshScript(), SSH_TRUST_MARKER));
        done.push(target.host);
      } catch (error) {
        this.logger.warn(
          `SSH CA trust not written on ${target.host}: ${(error as Error).message}`,
        );
        failed.push(target.host);
      }
    }
    return { version, done, pending: [], failed };
  }

  private async trustJobs(kubeconfig: string): Promise<TrustJobView[]> {
    const { batchApi } = this.kube.getKubeClient(kubeconfig);
    const jobs = await batchApi.listNamespacedJob({
      namespace: SUC_NAMESPACE,
      labelSelector: `upgrade.cattle.io/plan=${CA_TRUST_PLAN}`,
    });
    return (jobs.items ?? []).map((j) => {
      const labels = j.metadata?.labels ?? {};
      return {
        node: labels['upgrade.cattle.io/node'] ?? '',
        version: labels['upgrade.cattle.io/version'] ?? null,
        succeeded: (j.status?.succeeded ?? 0) > 0,
        failed: (j.status?.conditions ?? []).some(
          (c) => c.type === 'Failed' && c.status === 'True',
        ),
      };
    });
  }

  private record(
    op: InfrastructureOperationEntity,
    state: CaRotationState,
  ): Promise<InfrastructureOperationEntity> {
    op.metadata = { ...op.metadata, rotation: state } as never;
    op.currentStep = STEP[state.phase];
    op.progress = PROGRESS[state.phase];
    return this.operations.save(op);
  }

  private async finish(
    op: InfrastructureOperationEntity,
    state: CaRotationState,
    status: OperationStatus,
  ): Promise<void> {
    op.status = status;
    op.completedAt = new Date();
    await this.record(op, state);
    this.logger.log(`SSH CA rotation ${op.id} ${status.toLowerCase()}`);
  }
}

/** The public half of an OpenSSH private key, as `ssh-keygen -y` derives it. */
async function publicKeyOf(privateKey: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'flui-ca-'));
  try {
    const file = join(dir, 'key');
    await writeFile(
      file,
      privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`,
      {
        mode: 0o600,
      },
    );
    const { stdout } = await run('ssh-keygen', ['-y', '-f', file]);
    return stdout.trim();
  } catch {
    throw new BadRequestException('The private key is not an OpenSSH key.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
