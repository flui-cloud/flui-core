import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CloneAddress, withCloneAddress } from '../core/clone-address.core';
import type { CopyRemap } from '../core/copy-remap.core';
import type { CopiedStack } from '../core/copy-settle.core';
import { StackCloning } from '../core/stack-cloning.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { type StackSharedDependency } from '../entities/stack.entity';
import type { AttemptFacts } from '../executor/instance-attempts.service';
import { STACK_INSTANCE_BUSY_CODE, stackConflict } from '../stack-errors';

/** Of whoever asked for it: built through their own connection, and never open where the original is not. */
export function ownedCopy(
  { components, ...copied }: CopiedStack,
  addresses: Map<string, CloneAddress>,
  connections: Map<string, string>,
): CopiedStack {
  return {
    ...copied,
    components: components.map((c) => {
      const application = withCloneAddress(
        c.application,
        addresses.get(c.sourceApplicationId),
      );
      const repositoryId = connections.get(c.sourceApplicationId);
      return {
        ...c,
        application: repositoryId
          ? ({
              ...application,
              sourceConfig: { ...application.sourceConfig, repositoryId },
            } as ApplicationEntity)
          : application,
      };
    }),
  };
}

export function sharedBy(
  snapshot: StackSnapshot,
  { shared }: CopyRemap,
): StackSharedDependency[] {
  return shared.map(({ name, application, address }) => ({
    name,
    ...(application ? { applicationId: application.id } : { address }),
    onCopy: snapshot.shared.find((d) => d.name === name).onCopy,
  }));
}

export async function record(
  manager: EntityManager,
  { id, name, clusterId }: { id: string; name: string; clusterId: string },
  { attempt, requestedBy }: Pick<StackCloning, 'attempt' | 'requestedBy'>,
): Promise<string> {
  const operationId = randomUUID();
  const facts: AttemptFacts = { generation: attempt, clusterId };
  await manager.save(InfrastructureOperationEntity, [
    {
      id: operationId,
      operationType: OperationType.CLONE_STACK,
      status: OperationStatus.IN_PROGRESS,
      resourceType: 'stack',
      resourceId: id,
      resourceName: name,
      userId: requestedBy ?? undefined,
      startedAt: new Date(),
      progress: 0,
      metadata: facts as never,
    },
  ]);
  return operationId;
}

export const busy = (state: 'making' | 'leaving') =>
  stackConflict(
    STACK_INSTANCE_BUSY_CODE,
    state === 'making'
      ? 'This copy is being made already.'
      : 'This copy was given up and is being removed.',
  );
