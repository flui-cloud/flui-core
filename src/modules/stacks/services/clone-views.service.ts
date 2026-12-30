import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ceilingWithholds } from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { awaitsRealData, reachesOriginal } from '../core/stack-cloning.core';
import { InstanceData, dataView, newData } from '../data/instance-data.core';
import { realDataView } from '../data/real/real-data.core';
import { StackCloneDto } from '../dto/stack-clone.dto';
import { StackEntity } from '../entities/stack.entity';
import type { AttemptFacts } from '../executor/instance-attempts.service';
import { CloningStack } from '../repositories/stack-cloning.repository';

/** A permanent copy being made, or finished, as it is shown to whoever may read it. */
@Injectable()
export class CloneViewsService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly access: ApplicationAccessService,
  ) {}

  /** `readable` null: everything, for whoever has just made it. */
  async shown(
    stack: CloningStack,
    readable: ReadonlySet<string> | null,
    user?: AuthenticatedUser,
  ): Promise<StackCloneDto> {
    const { cloning } = stack;
    const { realData, data = null } = cloning;
    const [apps, operation] = await Promise.all([
      this.applicationsOf(stack),
      this.db.manager.findOne(InfrastructureOperationEntity, {
        where: { id: cloning.operationId },
      }),
    ]);
    const facts = (operation?.metadata ?? {}) as Partial<AttemptFacts>;
    const making = cloning.state === 'making';
    return {
      stackId: stack.id,
      projectId: stack.projectId,
      clusterId: stack.clusterId,
      name: stack.name,
      state: cloning.state,
      copyOf: cloning.from.name,
      reachesOriginal: reachesOriginal(cloning, stack.clusterId),
      operationId: cloning.operationId,
      progress: operation?.progress ?? 0,
      waitingFor: (making && facts.waitingFor) || [],
      trouble: (making && facts.trouble) || null,
      error: cloning.error ?? null,
      realData: realDataView(
        realData,
        data,
        (id) => apps.find((a) => a.id === id)?.componentName ?? 'database',
      ),
      steps: dataView(data, await this.logsFor(user, apps, data)).steps,
      copiesDataAgain:
        ['failed', 'needs_check'].includes(cloning.state) &&
        awaitsRealData(cloning),
      components: apps
        .filter((a) => !readable || readable.has(a.id))
        .map((a) => ({
          applicationId: a.id,
          name: a.componentName,
          status: a.status,
        })),
    };
  }

  /** Of a finished copy, how its brokers were set up and what came along with its data: what stayed behind is left to a person. */
  async setUpOf(
    user: AuthenticatedUser,
    stackId: string,
  ): Promise<StackCloneDto['steps']> {
    const { manager } = this.db;
    const stack = await manager.findOne(StackEntity, {
      where: { id: stackId, deletedAt: IsNull() },
    });
    const runs = stack?.copiedData?.setUp ?? [];
    if (!runs.length) return [];
    const apps = await manager.find(ApplicationEntity, {
      where: {
        id: In(runs.map((r) => r.component)),
        stackId,
        deletedAt: IsNull(),
      },
    });
    const data = {
      ...newData('restored'),
      runs: runs.filter((r) => apps.some((a) => a.id === r.component)),
    };
    return dataView(data, await this.logsFor(user, apps, data)).steps;
  }

  applicationsOf({ id, cloning }: CloningStack): Promise<ApplicationEntity[]> {
    return this.db.manager.find(ApplicationEntity, {
      where: {
        id: In(cloning.applicationIds),
        stackId: id,
        deletedAt: IsNull(),
      },
    });
  }

  /** What a step printed is data of its application, as its logs are. */
  private async logsFor(
    user: AuthenticatedUser | undefined,
    apps: ApplicationEntity[],
    data: InstanceData | null,
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    if (!user || !data || ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS)) {
      return readable;
    }
    for (const app of apps) {
      if (!data.runs.some((r) => r.component === app.id)) continue;
      if (await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, app)) {
        readable.add(app.id);
      }
    }
    return readable;
  }
}
