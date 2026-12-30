/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  MemoryRepository,
  matches,
} from '../../sandbox/testing/memory-repository';
import {
  StackInstanceState as S,
  canMove,
} from '../core/stack-instance-state.core';
import type { InstanceData } from '../data/instance-data.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { InstanceSleepRepository } from '../sleep/instance-sleep.repository';

/** What an expression of the repositories comes to for a row. */
function worked(
  row: StackInstanceEntity,
  key: string,
  expression: string,
): Date | number | null {
  if (expression === 'now()') return new Date();
  if (key === 'updatedAt') return row.updatedAt;
  if (key !== 'lockExpiresAt') return row.generation + 1;
  return row.lockExpiresAt > new Date() ? row.lockExpiresAt : null;
}

/** Written with the expressions the repositories use in place of values. */
export class InstanceRows extends MemoryRepository<StackInstanceEntity> {
  update = async (where: never, set: object) => {
    const found = this.rows.filter((row) => matches(row as never, where));
    for (const row of found) {
      for (const [key, value] of Object.entries(set)) {
        if (key === 'asleep' && typeof value === 'function') {
          const { forLastBackup: _, ...rest } = row.asleep ?? ({} as never);
          row.asleep &&= rest as never;
          continue;
        }
        const written =
          typeof value === 'function' ? worked(row, key, value()) : value;
        Object.assign(row, { [key]: written });
      }
    }
    return { affected: found.length };
  };
  find = async (query: never) =>
    (await super.find(query)) as StackInstanceEntity[];
}

/** The same conditions as the database's, over an array; the others are read from the real one. */
export class MemoryInstances extends StackInstancesRepository {
  private tokens = 0;
  constructor(
    private readonly memory: InstanceRows,
    private readonly apps: ApplicationEntity[],
  ) {
    super(memory as never);
  }
  async findById(instanceId: string) {
    const row = await this.memory.findOne({ where: { id: instanceId } });
    return row && { ...row };
  }
  // As from a database: what a worker changes and does not write is lost with it.
  async dataOf(instanceId: string) {
    return structuredClone(await super.dataOf(instanceId));
  }
  writeData(
    held: HeldInstance,
    data: InstanceData,
    versions?: StackInstanceVersion[],
  ) {
    return super.writeData(held, structuredClone(data), versions);
  }
  async hold(instanceId: string, ttl: number) {
    const row = this.memory.rows.find((r) => r.id === instanceId);
    if (!row || row.state === S.REMOVED) return null;
    if (row.lockExpiresAt && row.lockExpiresAt > new Date()) return null;
    row.lockToken = `token-${++this.tokens}`;
    row.lockExpiresAt = new Date(Date.now() + ttl);
    return { id: row.id, token: row.lockToken, generation: row.generation };
  }
  async release({ id: instanceId, token }: HeldInstance) {
    await this.memory.update({ id: instanceId, lockToken: token } as never, {
      lockToken: null,
      lockExpiresAt: null,
    });
  }
  async move(
    held: HeldInstance,
    to: S,
    facts: { lastError?: string; dataWanted?: object } = {},
  ) {
    const row = this.memory.rows.find(
      (r) =>
        r.id === held.id &&
        r.lockToken === held.token &&
        r.generation === held.generation &&
        canMove(r.state, to),
    );
    const waits = this.apps.some(
      (a) => a.stackInstanceId === held.id && a.status === 'waiting_for_room',
    );
    if (!row || (to === S.READY && waits)) return false;
    Object.assign(row, {
      state: to,
      lastError: facts.lastError ?? null,
      ...(facts.dataWanted ? { dataWanted: facts.dataWanted } : {}),
      ...(to === S.READY ? { asleep: null } : {}),
    });
    return true;
  }
}

export class MemorySleeps extends InstanceSleepRepository {
  constructor(private readonly memory: InstanceRows) {
    super(memory as never);
  }
  async notDown() {
    return this.memory.rows.filter(
      (r) => r.state === S.ASLEEP && !r.asleep?.down,
    );
  }
}
