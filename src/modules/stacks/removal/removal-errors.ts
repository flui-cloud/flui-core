import { ConflictException } from '@nestjs/common';
import { holding, instanceTitle } from '../core/instance-removal.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';

export const STACK_INSTANCE_NOT_BLOCKED_CODE = 'STACK_INSTANCE_NOT_BLOCKED';
export const STACK_INSTANCE_WAITS_FOR_BACKUP_CODE =
  'STACK_INSTANCE_WAITS_FOR_BACKUP';
export const HAS_TEMPORARY_INSTANCES_CODE = 'HAS_TEMPORARY_INSTANCES';

/** How whoever has to decide about an instance is told which one it is. */
export function namedInstance(instance: StackInstanceEntity) {
  return {
    id: instance.id,
    name: instanceTitle(instance),
    state: instance.state,
  };
}

export function hasInstances(
  code: string,
  what: string,
  instances: StackInstanceEntity[],
): ConflictException {
  const named = instances.map(namedInstance);
  const [some, them] =
    named.length === 1
      ? ['a temporary instance', 'it']
      : [`${named.length} temporary instances`, 'them'];
  return new ConflictException({
    statusCode: 409,
    code,
    message: `${what} still has ${some}: ${named.map((i) => i.name).join(', ')}. Remove ${them} first.`,
    instances: named,
  });
}

/** For instances an administrator stopped waiting for: asking again changes nothing until what they left is gone. */
export function leftBehindBy(
  code: string,
  what: string,
  abandoned: StackInstanceEntity[],
): ConflictException {
  const told = abandoned.map((instance) => {
    const left = holding(instance.remains).map(
      ({ kind, name, where }) =>
        `${kind} "${name}"${where ? ` (${where})` : ''}`,
    );
    return `${instanceTitle(instance)} left ${left.join(', ') || 'something Flui is still checking'}`;
  });
  return new ConflictException({
    statusCode: 409,
    code,
    message: `${what} cannot be deleted yet, because the removal of a temporary instance was given up before it was finished: ${told.join('; ')}. An administrator has to remove what is left where it is. Flui keeps checking, and once nothing is left the project can be deleted.`,
    instances: abandoned.map((instance) => ({
      ...namedInstance(instance),
      remains: holding(instance.remains),
    })),
  });
}
