import { EntityManager, In, IsNull } from 'typeorm';
import { PreviewWorkflowEntity } from '../../preview-builds/entities/preview-workflow.entity';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { goesAwayAt, previewKey, waitOf } from './stack-previews.core';

/**
 * By id, when those of closed pull requests go. Not for a repository previews
 * are no longer set up in: nobody looks at it, so they stay until their end.
 */
export async function leavingEarlier(
  manager: EntityManager,
  instances: StackInstanceEntity[],
): Promise<Map<string, Date>> {
  const waiting = instances.filter(
    (i) => !i.cleaningSince && waitOf(i.stack?.previews ?? null) > 0,
  );
  if (!waiting.length) return new Map();
  const stackId = In([...new Set(waiting.map((i) => i.stackId))]);
  const [closed, setUp] = await Promise.all([
    manager.find(StackPullRequestEntity, { where: { stackId, open: false } }),
    manager.find(PreviewWorkflowEntity, {
      where: {
        application: {
          stackId,
          stackInstanceId: IsNull(),
          deletedAt: IsNull(),
        },
      },
      relations: { application: true },
    }),
  ]);
  const found = new Map<string, Date>();
  for (const instance of waiting) {
    const { id, stackId: of, originKey, stack } = instance;
    const row = closed.find(
      (r) =>
        r.stackId === of &&
        previewKey(r.githubRepositoryId, r.number) === originKey &&
        setUp.some(
          (w) =>
            w.application.stackId === of &&
            w.githubRepositoryId === r.githubRepositoryId,
        ),
    );
    if (row) found.set(id, goesAwayAt(row, instance, stack.previews));
  }
  return found;
}
