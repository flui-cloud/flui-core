import {
  FindOptionsWhere,
  In,
  LessThanOrEqual,
  Not,
  Repository,
  UpdateResult,
} from 'typeorm';
import {
  StackInstanceState,
  WANTED_STATES,
} from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import type { DataWanted } from '../data/instance-data.core';
import { hasInstances } from '../removal/removal-errors';

type Rows = Pick<Repository<StackInstanceEntity>, 'find' | 'update'>;

/** Those not confirmed gone, with the stack that gives them a name. */
export function standingIn(
  rows: Rows,
  where: { projectId: string } | { stackId: string } | { clusterId: string },
): Promise<StackInstanceEntity[]> {
  return rows.find({
    where: { ...where, state: Not(StackInstanceState.REMOVED) },
    relations: { stack: true },
    order: { createdAt: 'ASC' },
  });
}

/** Final, and it makes whatever is being done for it out of date. */
export function askToGo(
  rows: Rows,
  which: FindOptionsWhere<StackInstanceEntity>,
  {
    ifExpired = false,
    dataWanted,
  }: { ifExpired?: boolean; dataWanted?: DataWanted } = {},
): Promise<UpdateResult> {
  return rows.update(
    {
      ...which,
      ...(ifExpired ? { expiresAt: LessThanOrEqual(new Date()) } : {}),
      state: In(WANTED_STATES),
    },
    {
      state: StackInstanceState.REMOVING,
      generation: () => '"generation" + 1',
      cleaningSince: new Date(),
      lastError: null,
      ...(dataWanted ? { dataWanted: dataWanted as never } : {}),
    },
  );
}

/**
 * For what is about to delete the thing they came from. `confirmed` are the
 * ones the person was shown and wants gone: with any other standing nothing is
 * asked of any. Answers with those that still have to go.
 */
export async function askThoseConfirmed(
  rows: Rows,
  where: { projectId: string } | { stackId: string },
  confirmed: string[],
  refusal: { code: string; what: string },
): Promise<StackInstanceEntity[]> {
  const standing = await standingIn(rows, where);
  const others = standing.filter((i) => !confirmed.includes(i.id));
  if (others.length) throw hasInstances(refusal.code, refusal.what, others);
  await askAllToGo(
    rows,
    standing.map((i) => i.id),
  );
  return standing;
}

/** One at a time and always in the same order, so two who ask for the same ones never wait for each other. */
export async function askAllToGo(rows: Rows, ids: string[]): Promise<number> {
  let asked = 0;
  for (const id of [...ids].sort((a, b) => a.localeCompare(b))) {
    asked += (await askToGo(rows, { id })).affected ?? 0;
  }
  return asked;
}
