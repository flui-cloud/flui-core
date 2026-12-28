import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { InstanceDefaults, sameNetwork } from '../core/instance-settings.core';
import type { StackInstanceDefaultsDto } from '../dto/instance-settings.dto';
import type { StackDetailResponseDto } from '../dto/stack-response.dto';
import { StackEntity } from '../entities/stack.entity';
import { STACK_NOT_SAVED_CODE, stackConflict } from '../stack-errors';
import { InstanceSettingsService } from './instance-settings.service';
import {
  StackInstanceAdmissionService,
  assertDefaultHours,
  assertMayOpen,
} from './stack-instance-admission.service';
import { StacksService } from './stacks.service';

/** What the temporary instances of one stack start from, for whoever may change that stack. */
@Injectable()
export class StackInstanceDefaultsService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly rows: Repository<StackEntity>,
    private readonly stacks: StacksService,
    private readonly admission: StackInstanceAdmissionService,
    private readonly settings: InstanceSettingsService,
  ) {}

  /** Replaces them all. Held to what a new one is held to, which is asked again when one is made. */
  async set(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { hours, network, signIn }: StackInstanceDefaultsDto,
  ): Promise<StackDetailResponseDto> {
    const stack = await this.stacks.get(user, projectId, stackId);
    if (!stack.saved) {
      throw stackConflict(
        STACK_NOT_SAVED_CODE,
        'Save this stack before saying what its temporary instances start from.',
      );
    }
    if (!(await this.stacks.changeable(user, projectId, stack.id))) {
      throw new ForbiddenException('You are not allowed to change this stack.');
    }
    const bounds = await this.admission.boundsOf(this.rows.manager, projectId);
    assertDefaultHours(bounds, hours);
    if (signIn === false) assertMayOpen(bounds);
    const there = stack.instanceDefaults?.network;
    // Checked when it was chosen, and again for whoever makes an instance.
    const kept = there && network && sameNetwork(there, network);
    const next: InstanceDefaults = {
      ...(hours ? { hours } : {}),
      ...(network
        ? {
            network: kept
              ? there
              : await this.settings.checked(user, network, stack.clusterId),
          }
        : {}),
      ...(signIn == null ? {} : { signIn }),
    };
    await this.rows.update(
      { id: stack.id, deletedAt: IsNull() },
      { instanceDefaults: Object.keys(next).length ? next : null },
    );
    return this.stacks.get(user, projectId, stackId);
  }
}
