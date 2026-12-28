import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  HeldInstance,
  heldAs,
  unlessToldSince,
} from '../repositories/stack-instances.repository';
import type {
  LeavesAwake,
  WokenForBackup,
} from '../last-backup/last-backup.core';
import type { InstanceSleep } from './instance-sleep.core';

const VISIT_EVERY_MS = 60_000;

/** What is written about the sleep of an instance. Each write is one conditional UPDATE. */
@Injectable()
export class InstanceSleepRepository {
  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
  ) {}

  /** False when it is not ready any more, or changed since it was read. */
  async fallAsleep(
    { id, generation }: StackInstanceEntity,
    asleep: InstanceSleep,
  ): Promise<boolean> {
    const { affected } = await this.rows.update(
      { id, generation, state: StackInstanceState.READY },
      {
        state: StackInstanceState.ASLEEP,
        generation: generation + 1,
        lastError: null,
        asleep: asleep as never,
      },
    );
    return affected === 1;
  }

  /** False when somebody else holds it, or something else is wanted now. */
  async write(held: HeldInstance, asleep: InstanceSleep): Promise<boolean> {
    const { affected } = await this.rows.update(heldAs(held), {
      asleep: asleep as never,
    });
    return affected === 1;
  }

  /** That it is woken for its last backup, before it is. False when it changed since it was read. */
  async markForBackup(
    instance: StackInstanceEntity,
    forLastBackup: WokenForBackup,
    leaves: LeavesAwake,
  ): Promise<boolean> {
    const { id, generation, asleep, dataWanted } = instance;
    const { affected } = await this.rows.update(
      {
        id,
        generation,
        state: StackInstanceState.ASLEEP,
        ...unlessToldSince(instance),
      },
      {
        asleep: { ...asleep, forLastBackup } as never,
        dataWanted: { ...dataWanted, leaves } as never,
      },
    );
    return affected === 1;
  }

  /** Why it did not wake, on one that still sleeps. */
  async note(id: string, lastError: string): Promise<void> {
    await this.rows.update(
      { id, state: StackInstanceState.ASLEEP },
      { lastError: lastError.slice(0, 2000) },
    );
  }

  /** Once a minute is enough. `updatedAt` stays: it says when the instance itself changed. */
  async visited({ id, activeAt }: StackInstanceEntity): Promise<void> {
    if (activeAt && Date.now() - activeAt.getTime() < VISIT_EVERY_MS) return;
    await this.rows.update(
      { id },
      { activeAt: () => 'now()', updatedAt: () => '"updatedAt"' },
    );
  }

  ready(): Promise<StackInstanceEntity[]> {
    return this.rows.find({ where: { state: StackInstanceState.READY } });
  }

  /** Asleep with something still running, and nobody on it. */
  notDown(): Promise<StackInstanceEntity[]> {
    return this.rows
      .createQueryBuilder('i')
      .where('i.state = :state', { state: StackInstanceState.ASLEEP })
      .andWhere(`i.asleep->>'down' IS NULL`)
      .andWhere('(i.lockExpiresAt IS NULL OR i.lockExpiresAt <= now())')
      .getMany();
  }
}
