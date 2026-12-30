import { HttpException, Injectable, Logger } from '@nestjs/common';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { InstanceSleepRepository } from './instance-sleep.repository';
import { InstanceSleepService } from './instance-sleep.service';
import { failedToWake, isWaking } from './instance-sleep.core';

export type VisitAnswer = 'open' | 'starting' | 'asleep' | 'no_room';

const REFUSED_FOR_MS = 30_000;

/**
 * A visit to an address of an instance by somebody already found allowed to
 * open it: nobody else ever gets here, so nobody else wakes anything.
 */
@Injectable()
export class InstanceVisitsService {
  private readonly logger = new Logger(InstanceVisitsService.name);
  private readonly refusedUntil = new Map<string, number>();

  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly sleeps: InstanceSleepRepository,
    private readonly sleep: InstanceSleepService,
  ) {}

  /**
   * `wakes`: a person opening a page, or a program with a credential of its
   * own. What a page left open asks by itself wakes nothing.
   */
  async visited(
    app: { stackInstanceId?: string | null } | null | undefined,
    { wakes }: { wakes: boolean },
  ): Promise<VisitAnswer> {
    if (!app?.stackInstanceId) return 'open';
    const instance = await this.instances.findById(app.stackInstanceId);
    if (!instance) return 'open';
    if (isWaking(instance)) return 'starting';
    const { id, state } = instance;
    if (state !== StackInstanceState.ASLEEP) {
      await this.sleeps
        .visited(instance)
        .catch((error: Error) =>
          this.logger.warn(`Visit to ${id} not recorded: ${error.message}`),
        );
      return 'open';
    }
    if (!wakes) return 'asleep';
    if (failedToWake(instance)) return 'no_room';
    const now = Date.now();
    if (now < (this.refusedUntil.get(id) ?? 0)) return 'no_room';
    try {
      await this.sleep.wakeUp(instance);
      this.refusedUntil.delete(id);
      return 'starting';
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      this.refusedUntil.set(id, now + REFUSED_FOR_MS);
      return 'no_room';
    }
  }
}
