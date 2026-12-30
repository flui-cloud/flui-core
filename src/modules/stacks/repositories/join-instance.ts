import { ObjectLiteral, QueryFailedError, Repository } from 'typeorm';
import { isWanted } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  instanceComponentExists,
  instanceLeaving,
  instanceNotFound,
} from '../stack-errors';

const UNIQUE_VIOLATION = '23505';

interface InstanceMember extends ObjectLiteral {
  slug: string;
  stackInstanceId?: string | null;
  componentName?: string | null;
}

/**
 * Writes a new application or install of an instance. The instance is held
 * while it is written, so once a removal is asked for the list of what has to
 * go is complete: nothing can join behind it.
 */
export async function joinInstance<T extends InstanceMember>(
  rows: Repository<T>,
  row: T,
): Promise<T> {
  const id = row.stackInstanceId!;
  try {
    return await rows.manager.transaction(async (manager) => {
      const instance = await manager.findOne(StackInstanceEntity, {
        where: { id },
        lock: { mode: 'pessimistic_read' },
      });
      if (!instance) throw instanceNotFound();
      if (!isWanted(instance.state)) throw instanceLeaving();
      const members = manager.getRepository<T>(rows.target);
      // A component made again has the same slug as the one it replaces.
      await members
        .createQueryBuilder()
        .update()
        .set({ slug: () => `"slug" || '-' || left("id"::text, 8)` } as never)
        .where('"slug" = :slug AND "stackInstanceId" = :id', {
          slug: row.slug,
          id,
        })
        .andWhere('"deletedAt" IS NOT NULL')
        .execute();
      return members.save(row);
    });
  } catch (error) {
    // Its slug follows from its component, so whichever is found taken first says the same.
    if (
      error instanceof QueryFailedError &&
      (error.driverError as { code?: string }).code === UNIQUE_VIOLATION
    ) {
      throw instanceComponentExists(row.componentName!);
    }
    throw error;
  }
}
