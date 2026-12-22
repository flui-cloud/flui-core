import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CAManagerService } from '../services/ca-manager.service';
import { KeyStorageService } from '../services/key-storage.service';
import {
  CaHandoverState,
  everyNodeHandedOver,
  handoverVersionOf,
} from './ca-handover.core';
import { normalizePublicKey } from './ca-rotation.core';
import { CaRotationService } from './ca-rotation.service';
import { handoverManifest, sshHandoverScript } from './ca-trust.core';

export interface CaHandoverStart {
  needed: boolean;
  /** Why nothing is handed over, when nothing is. */
  reason?: string;
  handover: InfrastructureOperationEntity | null;
}

function stateOf(op: InfrastructureOperationEntity): CaHandoverState {
  return (op.metadata as { handover: CaHandoverState }).handover;
}

/**
 * Hands the SSH CA over to an installation rebuilt from a platform backup. The
 * loaded records still name the lost installation's CA, with its private key:
 * it reaches, once, the servers that outlived the lost installation and trust
 * only it. Every node then trusts the new CA instead of the lost one, and the
 * lost one's private key is forgotten.
 */
@Injectable()
export class CaHandoverService {
  private readonly logger = new Logger(CaHandoverService.name);
  private running = false;

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly ca: CAManagerService,
    private readonly keys: KeyStorageService,
    private readonly rotations: CaRotationService,
  ) {}

  current(): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: { operationType: OperationType.HAND_OVER_SSH_CA },
      order: { createdAt: 'DESC' },
    });
  }

  async start(userId?: string): Promise<CaHandoverStart> {
    const underWay = await this.active();
    if (underWay) {
      void this.tick();
      return { needed: true, handover: underWay };
    }
    const signing = normalizePublicKey(
      await this.ca.getCAPublicKey().catch(() => ''),
    );
    if (!signing) {
      throw new ConflictException(
        'This installation has no SSH CA of its own to hand the nodes over to.',
      );
    }
    const recorded = await this.ca.getActiveCA();
    const lost = recorded ? normalizePublicKey(recorded.publicKey) : null;
    if (!lost || lost === signing) {
      return {
        needed: false,
        reason:
          'The records name the SSH CA this installation signs with: no node needs to be handed over.',
        handover: null,
      };
    }
    const rotation = await this.rotations.current();
    if (
      rotation &&
      [OperationStatus.PENDING, OperationStatus.IN_PROGRESS].includes(
        rotation.status,
      )
    ) {
      throw new ConflictException(
        'A rotation of the SSH CA is under way: finish or cancel it first (flui env rotate-ssh-ca).',
      );
    }
    const state: CaHandoverState = {
      phase: 'retrust',
      lostPublicKey: lost,
      publicKey: signing,
      clusters: {},
    };
    const saved = await this.operations.save(
      this.operations.create({
        operationType: OperationType.HAND_OVER_SSH_CA,
        status: OperationStatus.IN_PROGRESS,
        resourceType: 'installation',
        resourceName: 'SSH CA',
        resourceId: 'ssh-ca',
        userId,
        startedAt: new Date(),
        totalSteps: 1,
        currentStepIndex: 0,
        currentStepProgress: 0,
        progress: 10,
        currentStep: OperationStep.SSH_CA_HAND_OVER,
        metadata: { handover: state } as never,
      }),
    );
    void this.tick();
    return { needed: true, handover: saved };
  }

  @Cron(process.env.FLUI_CA_ROTATION_CRON || '* * * * *')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.advance();
    } catch (error) {
      this.logger.warn(
        `SSH CA handover did not advance: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }

  async advance(): Promise<void> {
    const op = await this.active();
    if (!op) return;
    const state = stateOf(op);
    const lostPrivateKey = await this.lostPrivateKey(state.lostPublicKey);
    state.clusters = await this.rotations.spread(
      {
        version: handoverVersionOf(state),
        manifest: () =>
          handoverManifest([state.lostPublicKey], [state.publicKey]),
        sshScript: () =>
          sshHandoverScript([state.lostPublicKey], [state.publicKey]),
        caPrivateKey: lostPrivateKey ?? undefined,
      },
      state.clusters,
    );
    if (everyNodeHandedOver(state)) {
      await this.forgetLostCa();
      state.phase = 'done';
      op.status = OperationStatus.COMPLETED;
      op.completedAt = new Date();
      op.progress = 100;
      this.logger.log(`SSH CA handover ${op.id} completed`);
    }
    op.metadata = { ...op.metadata, handover: state } as never;
    await this.operations.save(op);
  }

  /** Null when the records keep only its public half: servers reached over SSH then wait. */
  private async lostPrivateKey(publicKey: string): Promise<string | null> {
    const recorded = await this.ca.getActiveCA();
    if (
      !recorded?.encryptedPrivateKey ||
      normalizePublicKey(recorded.publicKey) !== publicKey
    ) {
      return null;
    }
    return this.keys.decryptKeyFromString(recorded.encryptedPrivateKey);
  }

  /** The records name this installation's CA from now on; the lost one can sign nothing more from here. */
  private async forgetLostCa(): Promise<void> {
    const publicKey = await this.ca.getCAPublicKey();
    const privateKey = await this.ca.getCAPrivateKey().catch(() => undefined);
    await this.ca.registerExternalCA(publicKey, {
      name: `cli-ca-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`,
      replace: true,
      privateKey,
      forgetReplacedPrivateKey: true,
      metadata: { source: 'ssh-ca-handover' },
    });
  }

  private active(): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: {
        operationType: OperationType.HAND_OVER_SSH_CA,
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
      order: { createdAt: 'DESC' },
    });
  }
}
