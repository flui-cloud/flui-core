import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ceilingWithholds } from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  InstanceData,
  InstanceDataView,
  dataView,
} from '../data/instance-data.core';
import { notKeptOf } from '../data/not-kept.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { StackCopyService } from '../services/stack-copy.service';
import {
  AttemptFacts,
  InstanceAttemptsService,
} from './instance-attempts.service';

export interface InstanceView {
  instance: StackInstanceEntity;
  /** What is being done for what is asked of it now, or was; null until that begins. */
  attempt: {
    operationId: string;
    status: OperationStatus;
    progress: number;
    waitingFor: string[];
    trouble: string | null;
    error: string | null;
  } | null;
  components: Array<{
    applicationId: string;
    name: string;
    status: ApplicationStatus;
  }>;
  /** The steps that ran on its data, with their output, and what is saved of it. */
  data: InstanceDataView;
}

/** What a temporary instance is now, for whoever may see it. */
@Injectable()
export class InstanceViewsService {
  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly attempts: InstanceAttemptsService,
    private readonly copies: StackCopyService,
    private readonly access: ApplicationAccessService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
  ) {}

  async of(
    user: AuthenticatedUser,
    instance: StackInstanceEntity,
  ): Promise<InstanceView> {
    const { id } = instance;
    const [attempt, members, data] = await Promise.all([
      this.attempts.latest(id),
      this.applications.find({
        where: { stackInstanceId: id, deletedAt: IsNull() },
        order: { componentName: 'ASC' },
      }),
      this.instances.dataOf(id),
    ]);
    return {
      instance,
      attempt:
        attempt && generationOf(attempt) === instance.generation
          ? attemptView(attempt)
          : null,
      components: members.map((a) => ({
        applicationId: a.id,
        name: a.componentName,
        status: a.status,
      })),
      data: dataView(
        data,
        await this.readableData(user, members, data),
        !!user.temporaryInstancesOnly,
        await this.notKept(instance, members, data),
      ),
    };
  }

  private async notKept(
    { id }: StackInstanceEntity,
    members: ApplicationEntity[],
    data: InstanceData | null,
  ): Promise<string[]> {
    const { snapshotSealed } = await this.instances.sealedOf(id);
    if (!snapshotSealed) return [];
    return notKeptOf(members, this.copies.unseal(snapshotSealed), data);
  }

  /** What a step printed is data of its application, as its logs are. */
  private async readableData(
    user: AuthenticatedUser,
    members: ApplicationEntity[],
    data: InstanceData | null,
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    if (ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS)) return readable;
    for (const app of members) {
      if (!data?.runs.some((r) => r.component === app.id)) continue;
      if (await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, app)) {
        readable.add(app.id);
      }
    }
    return readable;
  }
}

const generationOf = ({ metadata }: InfrastructureOperationEntity): number =>
  (metadata as unknown as AttemptFacts).generation;

function attemptView(
  op: InfrastructureOperationEntity,
): InstanceView['attempt'] {
  const { waitingFor, trouble } = op.metadata as unknown as AttemptFacts;
  const open = !op.completedAt;
  return {
    operationId: op.id,
    status: op.status,
    progress: op.progress,
    waitingFor: (open && waitingFor) || [],
    trouble: (open && trouble) || null,
    error: op.errorMessage ?? null,
  };
}
