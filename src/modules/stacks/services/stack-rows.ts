import { EntityManager, IsNull } from 'typeorm';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { toComponentName } from '../core/stack-components.core';
import { StackEntity } from '../entities/stack.entity';
import {
  projectNotFound,
  stackNameTaken,
  stackNotFound,
} from '../stack-errors';

/** Held for one write: see `write` of the membership. */
export async function holdProject(
  manager: EntityManager,
  projectId: string,
): Promise<void> {
  const project = await manager.findOne(ProjectEntity, {
    where: { id: projectId },
    lock: { mode: 'for_no_key_update' },
  });
  if (!project) throw projectNotFound(projectId);
}

export async function lockStack(
  manager: EntityManager,
  id: string,
  projectId: string,
): Promise<StackEntity> {
  const stack = await manager.findOne(StackEntity, {
    where: { id, projectId, deletedAt: IsNull() },
    lock: { mode: 'pessimistic_write' },
  });
  if (!stack) throw stackNotFound();
  return stack;
}

export async function assertNameFree(
  manager: EntityManager,
  projectId: string,
  name: string,
  except?: string,
): Promise<void> {
  const taken = await called(manager, projectId, name);
  if (taken.some((s) => s.id !== except)) throw stackNameTaken(name);
}

export async function called(
  manager: EntityManager,
  projectId: string,
  name: string,
): Promise<StackEntity[]> {
  const slug = toComponentName(name);
  const live = await manager.find(StackEntity, {
    where: { projectId, deletedAt: IsNull() },
  });
  return live.filter(
    (s) => s.slug === slug || toComponentName(s.name) === slug,
  );
}
