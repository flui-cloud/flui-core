import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { InstanceQueue } from '../executor/instance-queue.service';
import { StackInstancesService } from '../executor/stack-instances.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import {
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_NOT_READY_CODE,
  instanceLeaving,
  instanceNotFound,
  instanceWaking,
  stackConflict,
} from '../stack-errors';
import { InstanceSleep, isWaking } from './instance-sleep.core';
import { InstanceSleepRepository } from './instance-sleep.repository';

const TRIES = 3;

/** Asks for an instance to sleep or to wake. It answers at once; the executor does the rest. */
@Injectable()
export class InstanceSleepService {
  private readonly logger = new Logger(InstanceSleepService.name);

  constructor(
    private readonly requests: StackInstancesService,
    private readonly instances: StackInstancesRepository,
    private readonly sleeps: InstanceSleepRepository,
    private readonly work: InstanceWorkRepository,
    private readonly admission: StackInstanceAdmissionService,
    private readonly queue: InstanceQueue,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
  ) {}

  /** Asked twice it sleeps once. */
  async sleep(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<void> {
    await this.putToSleep(
      await this.requests.visible(user, projectId, id, 'update'),
      'person',
    );
  }

  async wake(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<void> {
    await this.wakeUp(
      await this.requests.visible(user, projectId, id, 'update'),
    );
  }

  async putToSleep(
    first: StackInstanceEntity,
    by: InstanceSleep['by'],
  ): Promise<void> {
    let instance = first;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const { id, state } = instance;
      if (state === StackInstanceState.ASLEEP) return;
      if (!isWanted(state)) throw instanceLeaving();
      if (isWaking(instance)) throw instanceWaking();
      if (state !== StackInstanceState.READY) throw notReady(state);
      const members = await this.applications.find({
        where: { stackInstanceId: id, deletedAt: IsNull() },
      });
      await this.assertNothingRuns(members);
      const copies = Object.fromEntries(
        members.flatMap((a) => (a.replicas > 0 ? [[a.id, a.replicas]] : [])),
      );
      const since = new Date().toISOString();
      if (await this.sleeps.fallAsleep(instance, { since, by, copies })) {
        this.logger.log(`Instance ${id} goes to sleep, asked by ${by}`);
        return this.tell(id);
      }
      // Whatever changed it since says that it is used.
      if (by === 'idle') return;
      instance = await this.again(id);
    }
    throw changing();
  }

  /**
   * Of two that ask together one starts it, and both are told it is starting.
   * `pastItsEnd` is for the last backup of one Flui is about to remove, and for
   * nobody else: whoever visits one that ended does not keep it alive.
   */
  async wakeUp(
    first: StackInstanceEntity,
    { pastItsEnd = false } = {},
  ): Promise<void> {
    let instance = first;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const { id, state, expiresAt } = instance;
      const isOver = !pastItsEnd && expiresAt <= new Date();
      if (!isWanted(state) || isOver) throw instanceLeaving();
      if (state !== StackInstanceState.ASLEEP) return;
      try {
        await this.admission.assertRoomAgain(instance);
      } catch (error) {
        await this.sleeps.note(
          id,
          `It could not be woken: ${(error as Error).message}`,
        );
        throw error;
      }
      if (await this.work.ask(instance)) {
        this.logger.log(`Instance ${id} wakes up`);
        return this.tell(id);
      }
      instance = await this.again(id);
    }
    throw changing();
  }

  /** A release stopped halfway never ends well, and a copy of a volume starts again what it had stopped. */
  private async assertNothingRuns(members: ApplicationEntity[]): Promise<void> {
    if (!members.length) return;
    const running = await this.operations.findOne({
      where: {
        resourceId: In(members.map((a) => a.id)),
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
    });
    if (!running) return;
    const app = members.find((a) => a.id === running.resourceId);
    throw stackConflict(
      STACK_INSTANCE_BUSY_CODE,
      `Something is being done to ${app.componentName ?? app.name}, such as a release or a backup. Try again once it is over.`,
    );
  }

  private async again(id: string): Promise<StackInstanceEntity> {
    const instance = await this.instances.findById(id);
    if (!instance) throw instanceNotFound();
    return instance;
  }

  /** What is recorded is done even when nobody can be told now: the periodic round finds it. */
  private async tell(id: string): Promise<void> {
    await this.queue
      .now(id)
      .catch((error: Error) =>
        this.logger.warn(`Instance ${id} waits for a round: ${error.message}`),
      );
  }
}

const notReady = (state: StackInstanceState) =>
  stackConflict(
    STACK_INSTANCE_NOT_READY_CODE,
    state === StackInstanceState.FAILED ||
      state === StackInstanceState.NEEDS_CHECK
      ? 'This temporary instance stopped before it was ready, so it cannot be put to sleep. Try it again, or remove it.'
      : 'This temporary instance is being prepared. It can be put to sleep once it is ready.',
  );

const changing = () =>
  stackConflict(
    STACK_INSTANCE_BUSY_CODE,
    'This temporary instance is changing right now. Try again.',
  );
