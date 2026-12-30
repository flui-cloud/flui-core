import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { LEAVING_STATES } from '../core/instance-removal.core';
import {
  StackInstanceState as S,
  WANTED_STATES,
  canMove,
} from '../core/stack-instance-state.core';
import { HeldInstance } from '../repositories/stack-instances.repository';
import { type Row } from './removal-rows';

/** The rules the real repository puts in its conditions, over rows in memory. */
export function memoryInstances(rows: MemoryRepository<Row>) {
  const row = () => rows.rows[0];
  const holds = (h: HeldInstance) =>
    row().lockToken === h.token && row().generation === h.generation;
  let tokens = 0;
  const save = (set: Row) => {
    Object.assign(row(), set, { updatedAt: new Date() });
    return true;
  };
  return {
    findById: async (id: string) => {
      const found = await rows.findOne({ where: { id } });
      return found && structuredClone(found);
    },
    dataOf: async () => row().data ?? null,
    hold: async (id: string, ttl: number) => {
      if (row().lockToken && row().lockExpiresAt > new Date()) return null;
      if (row().state === S.REMOVED) return null;
      const token = `t${++tokens}`;
      save({ lockToken: token, lockExpiresAt: new Date(Date.now() + ttl) });
      return { id, token, generation: row().generation };
    },
    keep: async (h: HeldInstance) => holds(h),
    release: async (h: HeldInstance) => {
      if (holds(h)) save({ lockToken: null, lockExpiresAt: null });
    },
    note: async (h: HeldInstance, facts: Row) =>
      holds(h) && LEAVING_STATES.includes(row().state) && save(facts),
    move: async (h: HeldInstance, to: S, facts: Row = {}) =>
      holds(h) &&
      canMove(row().state, to) &&
      save({
        state: to,
        ...facts,
        ...(to === S.REMOVED
          ? { remains: facts.remains ?? [], removedAt: new Date() }
          : {}),
      }),
    abandon: async () =>
      canMove(row().state, S.ABANDONED) && save({ state: S.ABANDONED }),
    leaving: () => rows.find({ where: {} }),
    clustersInUse: async () =>
      WANTED_STATES.includes(row().state) ? [row().clusterId] : [],
    requestRemovalOn: async () =>
      save({ state: S.REMOVING, cleaningSince: new Date() }),
  };
}
