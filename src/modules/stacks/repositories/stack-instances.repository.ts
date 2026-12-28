import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  In,
  IsNull,
  JsonContains,
  Not,
  Or,
  Repository,
} from 'typeorm';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { lockRow, unlockRow } from '../../common/leadership/row-lock';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  instanceNamespace,
  newInstanceCode,
} from '../core/stack-instance-names.core';
import type { InstanceSettings } from '../core/instance-settings.core';
import type { DataWanted, InstanceData } from '../data/instance-data.core';
import type { AskedRealData } from '../data/real/real-data.core';
import {
  isToldToGo,
  type LastBackupAsked,
  type LeavesAwake,
} from '../last-backup/last-backup.core';
import { LEAVING_STATES } from '../core/instance-removal.core';
import {
  StackInstanceState,
  WANTED_STATES,
  isWanted,
  statesBefore,
} from '../core/stack-instance-state.core';
import { StackEntity } from '../entities/stack.entity';
import {
  StackInstanceDependencyChoice,
  StackInstanceEntity,
  StackInstanceOrigin,
  StackInstanceRemain,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import type { DefinitionsAsk } from '../data/definitions/definitions.core';
import { stackNotFound } from '../stack-errors';
import { askAllToGo, askToGo, standingIn } from './standing-instances';

export interface NewStackInstance {
  stackId: string;
  clusterId: string;
  origin: StackInstanceOrigin;
  /** Asking again with the same key gives back the same instance. */
  originKey?: string;
  requestedBy: string | null;
  versions?: StackInstanceVersion[];
  dependencyChoices?: StackInstanceDependencyChoice[];
  reserved?: StackInstanceEntity['reserved'];
  ceiling?: StackInstanceEntity['ceiling'];
  /** What was chosen for it. Nothing writes it again. */
  settings?: InstanceSettings;
  expiresAt: Date;
  /** Recorded with the instance, so one that resumes copies the same thing. */
  snapshotSealed?: string;
  answersSealed?: string;
  /** Its databases are filled from the original before anything else of it runs. */
  realData?: AskedRealData;
  /** Its brokers are set up as those of the original, in the name of whoever asked. */
  definitions?: DefinitionsAsk;
}

/** An instance one worker holds, at the generation it found. */
export interface HeldInstance {
  id: string;
  token: string;
  generation: number;
}

const ATTEMPTS = 5;

/** The address of a dependency may carry a password; once the instance is gone only its name is kept. */
const CHOICES_BY_NAME = `COALESCE((SELECT jsonb_agg(jsonb_build_object('name', choice->'name')) FROM jsonb_array_elements("dependencyChoices") choice), '[]'::jsonb)`;

/** As `isToldToGo` reads it. */
const NOT_TOLD_TO_GO = Or(
  IsNull(),
  Not(JsonContains({ leaves: {} })),
  JsonContains({ leaves: { auto: true } }),
) as never;

/** Being told that it goes changes no generation: what was read before that must not be written over it. */
export const unlessToldSince = (instance: StackInstanceEntity) =>
  isToldToGo(instance) ? {} : { dataWanted: NOT_TOLD_TO_GO };

/**
 * The rows of the temporary instances. Every write is one conditional UPDATE,
 * so of two callers that cannot both be right only one is told it wrote.
 * Decides nothing about who may ask, nor how many there may be.
 */
@Injectable()
export class StackInstancesRepository {
  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
  ) {}

  findById(id: string): Promise<StackInstanceEntity | null> {
    return this.rows.findOne({ where: { id } });
  }

  /**
   * Records an instance before anything of it exists. `manager` is for a
   * caller that has to count and record in one transaction, as the admission
   * does: nobody else calls this.
   */
  async open(
    input: NewStackInstance,
    manager?: EntityManager,
  ): Promise<{ instance: StackInstanceEntity; created: boolean }> {
    if (!manager) {
      return this.rows.manager.transaction((own) => this.open(input, own));
    }
    const where = { id: input.stackId, deletedAt: IsNull() };
    const known = await manager.findOne(StackEntity, { where });
    if (!known) throw stackNotFound();
    // The project before the stack, as deleting the project takes them.
    await manager.findOne(ProjectEntity, {
      where: { id: known.projectId },
      lock: { mode: 'for_key_share' },
    });
    const stack = await manager.findOne(StackEntity, {
      where,
      lock: { mode: 'pessimistic_read' },
    });
    if (!stack) throw stackNotFound();
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const code = newInstanceCode();
      const originKey = input.originKey ?? code;
      const written = await manager
        .createQueryBuilder()
        .insert()
        .into(StackInstanceEntity)
        .values({
          code,
          stackId: stack.id,
          projectId: stack.projectId,
          clusterId: input.clusterId,
          namespace: instanceNamespace(stack.slug, code),
          state: StackInstanceState.REQUESTED,
          originKey,
          origin: input.origin,
          requestedBy: input.requestedBy,
          versions: input.versions ?? [],
          dependencyChoices: input.dependencyChoices ?? [],
          reserved: input.reserved ?? null,
          ceiling: input.ceiling ?? null,
          settings: input.settings ?? null,
          expiresAt: input.expiresAt,
          snapshotSealed: input.snapshotSealed ?? null,
          answersSealed: input.answersSealed ?? null,
          ...(input.realData
            ? { realData: { ...input.realData, generation: 1 } }
            : {}),
          ...(input.realData || input.definitions
            ? {
                dataWanted: {
                  ...(input.realData
                    ? { again: { generation: 1, from: 'real' as const } }
                    : {}),
                  ...(input.definitions
                    ? { definitions: input.definitions }
                    : {}),
                },
              }
            : {}),
        })
        .orIgnore()
        .returning('id')
        .execute();
      const [row] = written.raw as { id: string }[];
      const instance = await manager.findOne(StackInstanceEntity, {
        where: row
          ? { id: row.id }
          : { stackId: stack.id, originKey, cleaningSince: IsNull() },
      });
      if (instance) return { instance, created: !!row };
      // The one with this key began to leave in between, or the code was taken.
    }
    throw new Error(`No temporary instance of ${stack.id} could be recorded`);
  }

  /** Null when another worker holds it, or when it is gone. */
  async hold(id: string, ttlMs: number): Promise<HeldInstance | null> {
    const token = await lockRow(this.rows, id, ttlMs);
    if (!token) return null;
    const row = await this.findById(id);
    if (row && row.state !== StackInstanceState.REMOVED) {
      return { id, token, generation: row.generation };
    }
    await unlockRow(this.rows, id, token);
    return null;
  }

  /** False once the work must stop: another worker took over, or something else is wanted now. */
  async keep(held: HeldInstance, ttlMs: number): Promise<boolean> {
    const { affected } = await this.rows.update(heldAs(held), {
      lockExpiresAt: new Date(Date.now() + ttlMs),
    });
    return affected === 1;
  }

  /** What an ordinary read leaves out: the snapshot and the answers it was made with. */
  async sealedOf(
    id: string,
  ): Promise<Pick<StackInstanceEntity, 'snapshotSealed' | 'answersSealed'>> {
    const row = await this.rows.findOne({
      where: { id },
      select: { id: true, snapshotSealed: true, answersSealed: true },
    });
    return {
      snapshotSealed: row?.snapshotSealed ?? null,
      answersSealed: row?.answersSealed ?? null,
    };
  }

  async dataOf(id: string): Promise<InstanceData | null> {
    const row = await this.rows.findOne({
      where: { id },
      select: { id: true, data: true },
    });
    return row?.data ?? null;
  }

  /** What was found out while it was made. Written again by the next pass when this one no longer counts. */
  async writeOrigin(
    held: HeldInstance,
    origin: StackInstanceOrigin,
  ): Promise<void> {
    await this.rows.update(heldAs(held), { origin });
  }

  /** False when somebody else holds it, or something else is wanted now. */
  async writeData(
    held: HeldInstance,
    data: InstanceData,
    versions?: StackInstanceVersion[],
  ): Promise<boolean> {
    const { affected } = await this.rows.update(heldAs(held), {
      data: data as never,
      ...(versions ? { versions } : {}),
    });
    return affected === 1;
  }

  release(held: HeldInstance): Promise<void> {
    return unlockRow(this.rows, held.id, held.token);
  }

  /**
   * What the worker writes about its own work. False when it no longer counts:
   * the lock went to another, the generation moved on, or `to` does not follow
   * from where the instance is. Nor is one made ready while an application of
   * it waits for a server: ask `waitsForRoom` first, and say so. Never begins a removal, which is asked for.
   */
  async move(
    held: HeldInstance,
    to: StackInstanceState,
    facts: {
      lastError?: string | null;
      remains?: StackInstanceRemain[];
      dataWanted?: DataWanted;
    } = {},
  ): Promise<boolean> {
    const from = statesBefore(to).filter(
      (state) => to !== StackInstanceState.REMOVING || !isWanted(state),
    );
    const query = this.rows
      .createQueryBuilder()
      .update()
      .set({
        state: to,
        lastError: facts.lastError?.slice(0, 2000) ?? null,
        ...(facts.remains ? { remains: facts.remains } : {}),
        ...(facts.dataWanted ? { dataWanted: facts.dataWanted as never } : {}),
        ...(to === StackInstanceState.READY ? { asleep: null } : {}),
        ...(to === StackInstanceState.REMOVED
          ? {
              removedAt: new Date(),
              remains: facts.remains ?? [],
              snapshotSealed: null,
              answersSealed: null,
              data: null,
              dataWanted: null,
              dependencyChoices: () => CHOICES_BY_NAME,
            }
          : {}),
      })
      .where(heldAs(held))
      .andWhere({ state: In(from) });
    if (to === StackInstanceState.READY) {
      query.andWhere(
        `NOT EXISTS (SELECT 1 FROM "applications" m WHERE m."stackInstanceId" = "stack_instances"."id" AND m."deletedAt" IS NULL AND m."status" = :waits)`,
        { waits: ApplicationStatus.WAITING_FOR_ROOM },
      );
    }
    if (to === StackInstanceState.REMOVED) {
      for (const table of ['applications', 'catalog_installs']) {
        query.andWhere(
          `NOT EXISTS (SELECT 1 FROM "${table}" m WHERE m."stackInstanceId" = "stack_instances"."id" AND m."deletedAt" IS NULL)`,
        );
      }
    }
    return (await query.execute()).affected === 1;
  }

  /** What a removal found, without going anywhere: still leaving, blocked or abandoned as it was. */
  async note(
    held: HeldInstance,
    facts: { lastError: string | null; remains?: StackInstanceRemain[] },
  ): Promise<boolean> {
    const { affected } = await this.rows.update(
      { ...heldAs(held), state: In(LEAVING_STATES) },
      { ...facts, lastError: facts.lastError?.slice(0, 2000) ?? null },
    );
    return affected === 1;
  }

  standing(
    where: Parameters<typeof standingIn>[1],
  ): Promise<StackInstanceEntity[]> {
    return standingIn(this.rows, where);
  }

  leaving(): Promise<StackInstanceEntity[]> {
    return this.rows.find({ where: { state: In(LEAVING_STATES) } });
  }

  /** The clusters some instance is still wanted on. */
  async clustersInUse(): Promise<string[]> {
    const wanted = await this.rows.find({
      where: { state: In(WANTED_STATES) },
      select: { id: true, clusterId: true },
    });
    return [...new Set(wanted.map((i) => i.clusterId))];
  }

  /** Asks every instance of a cluster that is gone to go too. */
  async requestRemovalOn(clusterId: string): Promise<number> {
    const wanted = await this.rows.find({
      where: { clusterId, state: In(WANTED_STATES) },
      select: { id: true },
    });
    return askAllToGo(
      this.rows,
      wanted.map((i) => i.id),
    );
  }

  /**
   * Final, and it makes whatever is being done for the instance out of date.
   * The worker keeps its lock until it notices, so the removal starts on
   * something nobody is still adding to. False when it was asked for already
   * or, with `ifExpired`, when somebody extended it first.
   */
  async requestRemoval(
    id: string,
    options: { ifExpired?: boolean } = {},
  ): Promise<boolean> {
    const { affected } = await askToGo(this.rows, { id }, options);
    return affected === 1;
  }

  /**
   * The same, saying whether a last backup is made first. Only as the instance
   * was read: whoever is told false looks at it again, for what it holds may be
   * something else by now.
   */
  async requestRemovalWith(
    { id, generation, dataWanted }: StackInstanceEntity,
    lastBackup: LastBackupAsked,
    options: { ifExpired?: boolean } = {},
  ): Promise<boolean> {
    const { affected } = await askToGo(
      this.rows,
      { id, generation },
      { ...options, dataWanted: { ...dataWanted, lastBackup } },
    );
    return affected === 1;
  }

  /** What a person was told of one that sleeps past its end, or wakes for it. False when it changed since it was read. */
  tellToGo(
    instance: StackInstanceEntity,
    leaves: LeavesAwake,
  ): Promise<boolean> {
    return this.writeBeside(instance, { leaves });
  }

  /** The first time its end found something being done to it. */
  heldUp(instance: StackInstanceEntity, since: Date): Promise<boolean> {
    return this.writeBeside(instance, { heldUpSince: since.toISOString() });
  }

  /** Beside what is wanted of it, on one that is still as it was read. */
  private async writeBeside(
    instance: StackInstanceEntity,
    more: Partial<DataWanted>,
  ): Promise<boolean> {
    const { id, generation, state, dataWanted } = instance;
    const { affected } = await this.rows.update(
      { id, generation, state, ...unlessToldSince(instance) },
      { dataWanted: { ...dataWanted, ...more } as never },
    );
    return affected === 1;
  }

  /** What becomes of the last backup, for one that is going already. Whoever works on it starts over. */
  async askLastBackupAgain(
    { id, generation, dataWanted }: StackInstanceEntity,
    lastBackup: LastBackupAsked,
  ): Promise<boolean> {
    const { REMOVING, REMOVAL_BLOCKED, ABANDONED } = StackInstanceState;
    const { affected } = await this.rows.update(
      {
        id,
        generation,
        state: In([REMOVING, REMOVAL_BLOCKED, ABANDONED]),
      },
      {
        state: REMOVING,
        generation: generation + 1,
        cleaningSince: new Date(),
        lastError: null,
        remains: [],
        dataWanted: { ...dataWanted, lastBackup } as never,
      },
    );
    return affected === 1;
  }

  /** False when the instance is already on its way out, or somebody was told that it goes. One that slept past its end has another one now. */
  async extend(id: string, expiresAt: Date): Promise<boolean> {
    const { affected } = await this.rows.update(
      { id, state: In(WANTED_STATES), dataWanted: NOT_TOLD_TO_GO },
      { expiresAt, asleep: () => `"asleep" - 'forLastBackup'` },
    );
    return affected === 1;
  }

  /** Stops waiting for a removal that does not finish. What is left stays on record. */
  async abandon(id: string): Promise<boolean> {
    const { affected } = await this.rows.update(
      { id, state: In(statesBefore(StackInstanceState.ABANDONED)) },
      { state: StackInstanceState.ABANDONED },
    );
    return affected === 1;
  }
}

export function heldAs({ id, token, generation }: HeldInstance) {
  return { id, lockToken: token, generation };
}
