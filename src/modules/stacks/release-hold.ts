import { ConflictException } from '@nestjs/common';
import { EntityManager, IsNull, Not } from 'typeorm';
import type { ApplicationEntity } from '../applications/entities/application.entity';
import { StackInstanceState } from './core/stack-instance-state.core';
import { isOnlyForFlui } from './core/real-data-held.core';
import { awaitsRealData } from './core/stack-cloning.core';
import { InstanceData, isAtWork } from './data/instance-data.core';
import { OriginalStop, isStopOpen } from './data/real/original-stop.core';
import type { RealDataRequest } from './data/real/real-data.core';
import { StackInstanceEntity } from './entities/stack-instance.entity';
import { StackEntity } from './entities/stack.entity';
import {
  cloneDataNotReady,
  dataAtWork,
  instanceDataNotReady,
  originalStopped,
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_REAL_DATA_NOT_READY_CODE,
} from './stack-errors';

/**
 * Throw 409 while nothing of this copy may start: data of the original in it is
 * not ready, or Flui saves or puts back its data, or stopped it before that was
 * over. Only what makes the copy starts its parts then.
 */
export async function assertMayStart(
  manager: Pick<EntityManager, 'findOne'>,
  app: InCopy,
): Promise<void> {
  const { id, stackId, stackInstanceId } = app;
  if (stackInstanceId) {
    const data = await dataOfInstance(manager, stackInstanceId);
    if (isOnlyForFlui(data)) throw instanceDataNotReady();
    if (data && isAtWork(data, id)) throw dataAtWork();
    return;
  }
  const cloning = stackId && (await cloningOf(manager, stackId));
  if (!cloning) return;
  if (awaitsRealData(cloning)) throw cloneDataNotReady();
  if (cloning.data && isAtWork(cloning.data, id)) throw dataAtWork();
}

/** True while Flui holds back the scheduled jobs of this application, for the same reason. */
export async function holdsSchedules(
  manager: Pick<EntityManager, 'findOne'>,
  { id, stackId, stackInstanceId }: InCopy,
): Promise<boolean> {
  const data = stackInstanceId
    ? await dataOfInstance(manager, stackInstanceId)
    : stackId && (await cloningOf(manager, stackId))?.data;
  return !!data && isAtWork(data, id);
}

/**
 * Throw 409 while this application is stopped for a copy of its data, or about
 * to be: what began now would be cut short, or change what is being copied. A
 * person may start it all the same, and then the copy is what is lost.
 */
export async function assertNotStoppedForCopy(
  manager: Pick<EntityManager, 'find'>,
  { id, stackId }: Pick<ApplicationEntity, 'id' | 'stackId'>,
): Promise<void> {
  if (!stackId) return;
  const holding = (await stopsOf(manager, stackId)).find((stop) =>
    stop.apps.includes(id),
  );
  if (holding) throw originalStopped(holding.until);
}

/** The same for what changes which applications are in the stack: nothing could tell any more that they are stopped. */
export async function assertStackNotStoppedForCopy(
  manager: Pick<EntityManager, 'find'>,
  stackId: string,
): Promise<void> {
  const [holding] = await stopsOf(manager, stackId);
  if (holding) throw originalStopped(holding.until);
}

const stopsOf = async (
  manager: Pick<EntityManager, 'find'>,
  stackId: string,
): Promise<OriginalStop[]> =>
  (await copiesOf(manager, stackId))
    .map(({ data }) => data?.real?.stop)
    .filter((stop) => isStopOpen(stop) && Date.now() < Date.parse(stop.until));

/** A copy of a stack, temporary or permanent, and what was asked of it. */
export interface CopyOfStack {
  id: string;
  name: string;
  clusterId: string;
  isPermanent: boolean;
  /** A worker is making it, or is to. */
  isBeingMade: boolean;
  realData?: RealDataRequest | null;
  data?: InstanceData | null;
}

export async function copiesOf(
  manager: Pick<EntityManager, 'find'>,
  stackId: string,
): Promise<CopyOfStack[]> {
  const instances = await manager.find(StackInstanceEntity, {
    where: { stackId },
    select: {
      id: true,
      code: true,
      clusterId: true,
      state: true,
      realData: true as never,
      data: true as never,
    },
  });
  const clones = await manager.find(StackEntity, {
    where: { cloning: Not(IsNull()) },
    select: { id: true, name: true, clusterId: true, cloning: true as never },
  });
  return [
    ...instances.map(({ id, code, clusterId, state, realData, data }) => ({
      id,
      name: code,
      clusterId,
      isPermanent: false,
      isBeingMade: MADE_IN.has(state),
      realData,
      data,
    })),
    ...clones
      .filter((c) => c.cloning.from.stackId === stackId)
      .map(({ id, name, clusterId, cloning }) => ({
        id,
        name,
        clusterId,
        isPermanent: true,
        isBeingMade: cloning.state === 'making',
        realData: cloning.realData,
        data: cloning.data,
      })),
  ];
}

const MADE_IN = new Set([
  StackInstanceState.REQUESTED,
  StackInstanceState.PREPARING,
]);

type InCopy = Pick<ApplicationEntity, 'id' | 'stackId' | 'stackInstanceId'>;

const dataOfInstance = async (
  manager: Pick<EntityManager, 'findOne'>,
  id: string,
) =>
  (
    await manager.findOne(StackInstanceEntity, {
      where: { id },
      select: { id: true, data: true as never },
    })
  )?.data;

const cloningOf = async (manager: Pick<EntityManager, 'findOne'>, id: string) =>
  (
    await manager.findOne(StackEntity, {
      where: { id, cloning: Not(IsNull()) },
      select: { id: true, cloning: true as never },
    })
  )?.cloning;

/** Refused by `assertMayStart`: nothing was attempted. */
export const isHeldBack = (error: unknown): boolean =>
  error instanceof ConflictException &&
  [STACK_INSTANCE_REAL_DATA_NOT_READY_CODE, STACK_INSTANCE_BUSY_CODE].includes(
    (error.getResponse() as { code?: string }).code,
  );

/**
 * When to try again what the stop of the original held back: a little after it
 * starts again at the latest. Null when it was refused for anything else.
 */
export function triesAgainAt(error: unknown): Date | null {
  if (!isHeldBack(error)) return null;
  const { until } = (error as ConflictException).getResponse() as {
    until?: string;
  };
  return until ? new Date(Date.parse(until) + 60_000) : null;
}
