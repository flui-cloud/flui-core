import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Not } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  CloningState,
  StackCloning,
  copiedDataOf,
  isLocked,
  isWorkedOn,
} from '../core/stack-cloning.core';
import type { DefinitionsAsk } from '../data/definitions/definitions.core';
import type { InstanceData } from '../data/instance-data.core';
import type { RealDataRequest } from '../data/real/real-data.core';
import { StackEntity } from '../entities/stack.entity';

export interface HeldCloning {
  id: string;
  token: string;
  attempt: number;
}

export type CloningStack = StackEntity & { cloning: StackCloning };

/**
 * How far each permanent copy is, on the row of its stack. Every change reads
 * it with the row held, so two workers, or a worker and whoever asks for
 * something else, never write over each other.
 */
@Injectable()
export class StackCloningRepository {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /** Null once it is done, given up, or was never one. */
  async find(id: string): Promise<CloningStack | null> {
    const stack = await this.db.manager.findOne(StackEntity, {
      where: { id, deletedAt: IsNull() },
    });
    return stack?.cloning ? (stack as CloningStack) : null;
  }

  /** Those with work to do and nobody on them. */
  async unattended(): Promise<string[]> {
    const stacks = await this.db.manager.find(StackEntity, {
      where: { cloning: Not(IsNull()), deletedAt: IsNull() },
    });
    return stacks
      .filter(({ cloning }) => isWorkedOn(cloning) && !isLocked(cloning))
      .map((s) => s.id);
  }

  async hold(id: string, ttlMs: number): Promise<HeldCloning | null> {
    const token = randomUUID();
    const held = await this.change(id, (cloning) =>
      isWorkedOn(cloning) && !isLocked(cloning)
        ? { ...cloning, lock: { token, until: from(ttlMs) } }
        : null,
    );
    return held && { id, token, attempt: held.attempt };
  }

  /** False once the work must stop: another worker took over, or something else is wanted now. */
  async keep(held: HeldCloning, ttlMs: number): Promise<boolean> {
    const kept = await this.change(held.id, (cloning) =>
      isHeldAs(cloning, held)
        ? { ...cloning, lock: { token: held.token, until: from(ttlMs) } }
        : null,
    );
    return !!kept;
  }

  async release({ id, token }: HeldCloning): Promise<void> {
    await this.change(id, (cloning) =>
      cloning.lock?.token === token ? { ...cloning, lock: null } : null,
    );
  }

  async note(
    held: HeldCloning,
    { state, error }: { state?: CloningState; error: string | null },
  ): Promise<boolean> {
    const noted = await this.change(held.id, (cloning) =>
      isHeldAs(cloning, held)
        ? {
            ...cloning,
            state: state ?? cloning.state,
            error: error?.slice(0, 2000) ?? null,
          }
        : null,
    );
    return !!noted;
  }

  /**
   * What was done to its data. What its databases wrote down before `linesFrom`
   * stays closed on each application, whatever becomes of the stack.
   */
  async writeData(held: HeldCloning, data: InstanceData): Promise<boolean> {
    const written = await this.change(
      held.id,
      async (cloning, _stack, manager) => {
        if (!isHeldAs(cloning, held)) return null;
        const { linesFrom } = data;
        if (linesFrom) {
          await manager.update(
            ApplicationEntity,
            { id: In(cloning.applicationIds) },
            { linesFrom: new Date(linesFrom) },
          );
        }
        return { ...cloning, data };
      },
    );
    return !!written;
  }

  /** The copy runs: from here on it is a stack like any other. */
  finish(held: HeldCloning): Promise<boolean> {
    return this.end(held, {});
  }

  /** Nothing of it is left, so the stack goes too. */
  dissolve(held: HeldCloning): Promise<boolean> {
    return this.end(held, { deletedAt: new Date() });
  }

  /**
   * Another attempt at one that stopped. `begin` records it, in the same
   * transaction. `realData` has the data of the original copied again, whatever
   * is there. False when it is not stopped any more.
   */
  async again(
    id: string,
    seen: number,
    dataChecked: boolean,
    begin: (manager: EntityManager, stack: CloningStack) => Promise<string>,
    realData?: Omit<RealDataRequest, 'generation'>,
    definitions?: DefinitionsAsk,
  ): Promise<boolean> {
    const asked = await this.change(id, async (cloning, stack, manager) => {
      if (cloning.attempt !== seen || isWorkedOn(cloning)) return null;
      // The database's clock, which is the one releases are written with.
      const [{ now }] = dataChecked
        ? await manager.query('SELECT now() AS now')
        : [{ now: null }];
      return {
        ...cloning,
        state: 'making',
        attempt: seen + 1,
        operationId: await begin(manager, stack),
        error: null,
        ...(realData ? realDataAsked(realData, seen + 1, definitions) : {}),
        ...(now ? { dataCheckedAt: new Date(now).toISOString() } : {}),
      };
    });
    return !!asked;
  }

  /**
   * Final. Whoever is working on it keeps its lock until it notices, so the
   * removal starts on something nobody still adds to.
   */
  async giveUp(id: string): Promise<void> {
    await this.change(id, (cloning) =>
      cloning.state === 'leaving'
        ? null
        : {
            ...cloning,
            state: 'leaving',
            attempt: cloning.attempt + 1,
            error: null,
          },
    );
  }

  private end(held: HeldCloning, set: { deletedAt?: Date }): Promise<boolean> {
    return this.db.transaction(async (manager) => {
      const stack = await this.locked(manager, held.id);
      if (!stack || !isHeldAs(stack.cloning, held)) return false;
      await manager.update(StackEntity, { id: held.id }, {
        ...set,
        copiedData: copiedDataOf(stack.cloning, stack.clusterId),
        cloning: null,
      } as never);
      return true;
    });
  }

  /** Null when `decide` leaves it as it is, or when it is no longer being made. */
  private change(
    id: string,
    decide: (
      cloning: StackCloning,
      stack: CloningStack,
      manager: EntityManager,
    ) => StackCloning | null | Promise<StackCloning | null>,
  ): Promise<StackCloning | null> {
    return this.db.transaction(async (manager) => {
      const stack = await this.locked(manager, id);
      if (!stack) return null;
      const cloning = await decide(stack.cloning, stack, manager);
      if (!cloning) return null;
      await manager.update(StackEntity, { id }, {
        cloning,
        updatedAt: () => '"updatedAt"',
      } as never);
      return cloning;
    });
  }

  private async locked(
    manager: EntityManager,
    id: string,
  ): Promise<CloningStack | null> {
    const stack = await manager.findOne(StackEntity, {
      where: { id, deletedAt: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
    return stack?.cloning ? (stack as CloningStack) : null;
  }
}

const from = (ttlMs: number) => new Date(Date.now() + ttlMs).toISOString();

const isHeldAs = (
  { lock, attempt }: StackCloning,
  held: HeldCloning,
): boolean => lock?.token === held.token && attempt === held.attempt;

/** What is recorded for the attempt that has to copy the data of the original. */
export const realDataAsked = (
  asked: Omit<RealDataRequest, 'generation'>,
  attempt: number,
  definitions?: DefinitionsAsk,
): Pick<StackCloning, 'realData' | 'dataWanted'> => ({
  realData: { ...asked, generation: attempt },
  dataWanted: {
    again: { generation: attempt, from: 'real' },
    ...(definitions ? { definitions } : {}),
  },
});
