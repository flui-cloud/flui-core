import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ReleaseOvertakenError } from '../../applications/services/application-deploy.service';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { dataWorld } from './data-world';

export type Op = InfrastructureOperationEntity & {
  metadata: Record<string, any>;
};

/** Releases that are recorded when asked for, and end when told to. */
export function releasesWorld(
  ops: MemoryRepository<Op>,
  own: () => ApplicationEntity[],
  cluster: ReturnType<typeof dataWorld>,
) {
  const released: string[] = [];
  const deploys = {
    setDesiredImage: async (
      appId: string,
      image: string,
      by: { expectedGeneration: number },
    ) => {
      const app = own().find((a) => a.id === appId);
      if (by.expectedGeneration !== (app.desiredImageGeneration ?? 0)) {
        throw new ReleaseOvertakenError();
      }
      app.desiredImageGeneration = by.expectedGeneration + 1;
      Object.assign(app, { imageRef: image, status: 'updating' });
      released.push(app.componentName);
      const copies = app.replicas > 1 ? ` x${app.replicas}` : '';
      cluster.happened.push(`release ${app.componentName}${copies}`);
      const op = ops.create({
        operationType: OperationType.DEPLOY_APPLICATION,
        status: OperationStatus.PENDING,
        resourceId: appId,
        metadata: { imageRef: image, generation: app.desiredImageGeneration },
      });
      return ops.save(op);
    },
  };
  const open = () =>
    ops.rows.filter(
      (o) =>
        o.operationType === OperationType.DEPLOY_APPLICATION && !o.completedAt,
    );
  const end = (op: Op, status: OperationStatus, more: Partial<Op> = {}) => {
    const app = own().find((a) => a.id === op.resourceId);
    Object.assign(op, { status, completedAt: new Date(), ...more });
    const newest = op.metadata.generation === app?.desiredImageGeneration;
    if (app && newest) {
      app.status = (
        status === OperationStatus.COMPLETED ? 'running' : 'failed'
      ) as never;
    }
  };
  /** Every release that is going ends well. */
  const settleReleases = () => {
    for (const op of open()) {
      end(op, OperationStatus.COMPLETED);
      cluster.volumeOf(own().find((a) => a.id === op.resourceId));
    }
    cluster.endJobs();
  };
  const failRelease = (
    name: string,
    errorMessage = 'exit code 1',
    currentStep: OperationStep | null = OperationStep.APP_DEPLOY_WAIT_READY,
  ) => {
    const op = open().find(
      (o) => o.resourceId === own().find((a) => a.componentName === name).id,
    );
    end(op, OperationStatus.FAILED, { errorMessage, currentStep } as never);
    return op;
  };

  return { released, deploys, settleReleases, failRelease };
}
