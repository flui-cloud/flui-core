import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  In,
  IsNull,
  JsonContains,
  LessThanOrEqual,
  Or,
  Repository,
} from 'typeorm';
import type { DataWanted } from '../data/instance-data.core';
import { isToldToGo } from '../last-backup/last-backup.core';
import type { AskedRealData } from '../data/real/real-data.core';
import {
  StackInstanceState,
  WANTED_STATES,
} from '../core/stack-instance-state.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { leavingEarlier } from '../previews/leaving-earlier';
import { isPreviewKey } from '../previews/stack-previews.core';

const BEING_MADE = [StackInstanceState.REQUESTED, StackInstanceState.PREPARING];
const SETTLED = [
  StackInstanceState.READY,
  StackInstanceState.ASLEEP,
  StackInstanceState.FAILED,
  StackInstanceState.NEEDS_CHECK,
];

export interface WantedWork {
  versions?: StackInstanceVersion[];
  dataChecked?: boolean;
  /** All its data is saved before anything changes. */
  saveData?: boolean;
  /** Its data is thrown away and made again: from nothing, or from what was saved. */
  dataFrom?: 'empty' | 'saved';
  /** The same, from the databases of the original. */
  realData?: AskedRealData;
}

/** What the periodic round looks for, and the one write that asks for more work on an instance. */
@Injectable()
export class InstanceWorkRepository {
  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
  ) {}

  /**
   * Another try, or other versions. Whatever is being done for the instance is
   * out of date from here on. False when it changed since it was read, a
   * removal included: read it again.
   */
  async ask(
    { id, generation, state, dataWanted, versions }: StackInstanceEntity,
    wanted: WantedWork = {},
  ): Promise<boolean> {
    const next = generation + 1;
    const from = wanted.realData ? 'real' : wanted.dataFrom;
    const about: DataWanted = {
      ...(wanted.dataChecked ? { checked: next } : {}),
      // Other versions for one that stopped are another update, saved first only when that is asked of it.
      ...(wanted.versions && dataWanted?.save && SETTLED.includes(state)
        ? { save: undefined }
        : {}),
      ...(wanted.saveData ? { save: { generation: next, versions } } : {}),
      ...(from
        ? {
            again: {
              generation: next,
              from,
              ...(wanted.versions ? { versionsBefore: versions } : {}),
            },
          }
        : {}),
    };
    const { affected } = await this.rows.update(
      { id, generation, state },
      {
        state: StackInstanceState.PREPARING,
        generation: next,
        lastError: null,
        // One whose worker is gone would read as nobody working on this for as long.
        lockExpiresAt: () =>
          'CASE WHEN "lockExpiresAt" > now() THEN "lockExpiresAt" END',
        ...(wanted.versions ? { versions: wanted.versions } : {}),
        ...(Object.keys(about).length
          ? { dataWanted: { ...dataWanted, ...about } as never }
          : {}),
        ...(wanted.realData
          ? { realData: { ...wanted.realData, generation: next } as never }
          : {}),
        // The database's clock, which is the one releases are written with.
        ...(wanted.dataChecked ? { dataCheckedAt: () => 'now()' } : {}),
      },
    );
    return affected === 1;
  }

  /** Being made, with nobody on it: never begun, between two looks, or left by a worker that is gone. */
  unattended(now: Date): Promise<StackInstanceEntity[]> {
    return this.rows.find({
      where: {
        state: In(BEING_MADE),
        lockExpiresAt: Or(IsNull(), LessThanOrEqual(now)),
      },
    });
  }

  /** Also one a person was told goes, wherever its end is now. */
  async expired(now: Date): Promise<StackInstanceEntity[]> {
    const state = In(WANTED_STATES);
    const found = await this.rows.find({
      where: [
        { state, expiresAt: LessThanOrEqual(now) },
        { state, dataWanted: JsonContains({ leaves: {} }) as never },
      ],
    });
    return found.filter((i) => i.expiresAt <= now || isToldToGo(i));
  }

  wanted(): Promise<StackInstanceEntity[]> {
    return this.rows.find({ where: { state: In(WANTED_STATES) } });
  }

  /** Of these, when those of closed pull requests go. */
  async leavingEarlier(
    instances: StackInstanceEntity[],
  ): Promise<Map<string, Date>> {
    const ids = instances
      .filter((i) => isPreviewKey(i.originKey))
      .map((i) => i.id);
    if (!ids.length) return new Map();
    return leavingEarlier(
      this.rows.manager,
      await this.rows.find({
        where: { id: In(ids) },
        relations: { stack: true },
      }),
    );
  }

  /** Those of `ids` nobody has to work on: ready, or stopped until somebody asks. */
  async settledOf(ids: string[]): Promise<StackInstanceEntity[]> {
    if (!ids.length) return [];
    return this.rows.find({ where: { id: In(ids), state: In(SETTLED) } });
  }

  /** On one that is ready, whose only error is this one: null once it is over. */
  async noteOnReady(id: string, lastError: string | null): Promise<void> {
    await this.rows.update(
      { id, state: StackInstanceState.READY },
      { lastError },
    );
  }

  byOrigin(
    stackId: string,
    originKey: string,
  ): Promise<StackInstanceEntity | null> {
    return this.rows.findOne({
      where: { stackId, originKey, cleaningSince: IsNull() },
    });
  }
}
