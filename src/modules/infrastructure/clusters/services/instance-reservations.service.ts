import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, MoreThan, Not, Repository } from 'typeorm';
import {
  HeldRoom,
  SILENT_WORKER_MS,
} from '../../../stacks/core/instance-room.core';
import { StackInstanceState } from '../../../stacks/core/stack-instance-state.core';
import { StackInstanceEntity } from '../../../stacks/entities/stack-instance.entity';

/**
 * The room temporary instances were promised on a cluster and are not using
 * yet. Read it before reading the pods: an instance that becomes ready in
 * between is then counted once at least, never not at all.
 */
@Injectable()
export class InstanceReservationsService {
  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly instances: Repository<StackInstanceEntity>,
  ) {}

  /**
   * `since` is for figures read earlier: an instance that changed after they
   * were is counted too, as its containers may not be in them.
   *
   * One past its end holds nothing, nor does one whose worker went silent long
   * ago: otherwise what nobody goes on with would keep its room for days. One
   * nobody works on right now is between two steps, and holds until its end.
   */
  on(
    clusterId: string,
    { manager, since }: { manager?: EntityManager; since?: Date } = {},
  ): Promise<HeldRoom[]> {
    const rows = manager?.getRepository(StackInstanceEntity) ?? this.instances;
    const now = Date.now();
    const alive = { clusterId, expiresAt: MoreThan(new Date(now)) };
    const preparing = { ...alive, state: StackInstanceState.PREPARING };
    return rows.find({
      where: [
        { ...alive, state: StackInstanceState.REQUESTED },
        { ...preparing, lockExpiresAt: IsNull() },
        {
          ...preparing,
          lockExpiresAt: MoreThan(new Date(now - SILENT_WORKER_MS)),
        },
        ...(since
          ? [
              {
                ...alive,
                state: Not(StackInstanceState.ASLEEP),
                cleaningSince: IsNull(),
                updatedAt: MoreThan(since),
              },
            ]
          : []),
      ],
      select: { id: true, namespace: true, reserved: true },
    });
  }
}
