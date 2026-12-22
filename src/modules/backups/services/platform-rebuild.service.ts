import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  PlatformRebuildView,
  RECORDED_STEPS,
  RebuildOperationRow,
  RebuildOperationState,
  isRecordedStep,
  rebuildView,
  reportStep,
} from '../utils/platform-rebuild.util';

/**
 * The rebuild of the installation this one replaced. `backup platform apply`
 * opens the operation as it makes this installation the lost one; the CLI
 * reports each later step, from whichever computer takes it.
 */
@Injectable()
export class PlatformRebuildService {
  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
  ) {}

  /** The rebuild still open, or else the latest one. */
  async current(): Promise<PlatformRebuildView | null> {
    const open = await this.latest(OperationStatus.IN_PROGRESS);
    const row = open ?? (await this.latest());
    return row ? rebuildView(row as RebuildOperationRow) : null;
  }

  async report(
    operationId: string,
    step: string,
    error?: string | null,
  ): Promise<PlatformRebuildView> {
    if (!isRecordedStep(step)) {
      throw new BadRequestException(
        `The installation records these steps of a rebuild: ${RECORDED_STEPS.join(', ')}.`,
      );
    }
    const row = await this.operations.findOne({
      where: {
        id: operationId,
        operationType: OperationType.REBUILD_INSTALLATION,
      },
    });
    const state = row?.metadata?.rebuild as RebuildOperationState | undefined;
    if (!row || !state) {
      throw new NotFoundException(
        `No rebuild ${operationId} on this installation.`,
      );
    }
    const now = new Date();
    const next = reportStep(state, step, { error, at: now });
    row.metadata = { ...row.metadata, rebuild: next.state };
    row.currentStep = next.currentStep ?? undefined;
    row.currentStepIndex = next.currentStepIndex;
    row.progress = next.progress;
    row.errorMessage = next.state.error?.message ?? undefined;
    if (next.completed) {
      row.status = OperationStatus.COMPLETED;
      row.completedAt ??= now;
    }
    await this.operations.save(row);
    return rebuildView(row as RebuildOperationRow);
  }

  private latest(
    status?: OperationStatus,
  ): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: {
        operationType: OperationType.REBUILD_INSTALLATION,
        ...(status ? { status } : {}),
      },
      order: { createdAt: 'DESC' },
    });
  }
}
