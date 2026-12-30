import { Inject, Injectable, Optional } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import {
  CopyAnswers,
  CopyDestination,
  sharedServices,
} from '../core/copy-remap.core';
import { WANTED_STATES } from '../core/stack-instance-state.core';
import {
  chosenNetwork,
  opensToAnybody,
  realDataNeverCame,
} from '../core/instance-settings.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import {
  StackInstanceEntity,
  StackInstanceOrigin,
} from '../entities/stack-instance.entity';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { InstanceDataService } from '../data/instance-data.service';
import { InstanceSpaceService } from '../services/instance-space.service';
import { StackCopyService } from '../services/stack-copy.service';
import { CopyRows, CopyRowsService } from './copy-rows.service';
import { CannotGoOnError, OutOfDateError } from './executor-errors';
import {
  INSTANCE_ADDRESSES_PORT,
  InstanceAddressesPort,
} from './instance-ports';
import { named } from './pass';

/** What a temporary instance is made of, and the place it runs in. */
@Injectable()
export class InstanceMakingService {
  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly copies: StackCopyService,
    private readonly rows: CopyRowsService,
    private readonly data: InstanceDataService,
    private readonly space: InstanceSpaceService,
    @Optional()
    @Inject(INSTANCE_ADDRESSES_PORT)
    private readonly addresses?: InstanceAddressesPort,
  ) {}

  /** What it is made of: recorded in one go the first time, and from then on only read. */
  async recorded(
    held: HeldInstance,
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
    answers: CopyAnswers,
  ): Promise<CopyRows> {
    const known = await this.rows.of({ stackInstanceId: held.id });
    if (known.applications.length || (await this.rows.wereSaved(held.id))) {
      assertWhole(snapshot, known);
      return known;
    }
    const destination = await this.destinationOf(instance, snapshot);
    const remap = await this.copies.remap(snapshot, {
      destination,
      versions: instance.versions,
      answers,
    });
    if (instance.realData && remap.carriesSourceKeys) {
      await this.data.assertMayCarry(instance, snapshot, remap);
    }
    const copied = await this.copies.settle(snapshot, remap);
    await this.copies.assertClean(
      snapshot,
      remap,
      copied.components.map((c) => this.copies.manifestsOf(c)),
    );
    await this.rows.save(
      snapshot,
      copied,
      destination,
      {
        stackInstanceId: held.id,
        userId: instance.requestedBy,
        diskMustHold: instance.ceiling?.diskMustHold,
      },
      (manager) => this.claim(manager, held),
    );
    return this.rows.of({ stackInstanceId: held.id });
  }

  /** Whoever still holds it, and only while its generation is the one wanted, may add to it. */
  private async claim(
    manager: EntityManager,
    { id, token, generation }: HeldInstance,
  ): Promise<void> {
    const row = await manager.findOne(StackInstanceEntity, {
      where: { id, lockToken: token, generation, state: In(WANTED_STATES) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!row) throw new OutOfDateError('It is not this worker that makes it.');
  }

  async place(
    held: HeldInstance,
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
    answers: CopyAnswers,
  ): Promise<void> {
    const { shared, carriesSourceKeys, refused } = await this.copies.remap(
      snapshot,
      {
        destination: await this.destinationOf(instance, snapshot),
        versions: instance.versions,
        answers,
      },
    );
    const [lost] = refused;
    if (lost) throw new CannotGoOnError(lost.reason, lost.component);
    if (
      carriesSourceKeys &&
      (opensToAnybody(instance) ||
        ['open', 'listed'].includes(chosenNetwork(instance)?.mode))
    ) {
      throw new CannotGoOnError(
        'It is given a key of the original, so it is not made with an open network or open addresses.',
      );
    }
    // What the stack shares is real, and it would be read with data that is too.
    const { realData } = instance;
    const real =
      !!realData &&
      !realDataNeverCame(realData, await this.instances.dataOf(instance.id));
    const { untrusted } = await this.space.prepare(instance.id, {
      shared: real ? [] : sharedServices(snapshot, shared),
      untrusted:
        real ||
        carriesSourceKeys ||
        instance.versions.some((v) => v.from === 'pull_request'),
    });
    const { origin } = instance;
    const found: Pick<StackInstanceOrigin, 'keptClosed' | 'carriesKeys'> = {
      ...(untrusted && !chosenNetwork(instance) ? { keptClosed: true } : {}),
      ...(carriesSourceKeys ? { carriesKeys: true } : {}),
    };
    if (
      Object.keys(found).some((what) => !origin[what as keyof typeof found])
    ) {
      await this.instances.writeOrigin(held, { ...origin, ...found });
    }
  }

  private async destinationOf(
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
  ): Promise<CopyDestination> {
    return {
      kind: 'instance',
      code: instance.code,
      namespace: instance.namespace,
      clusterId: instance.clusterId,
      projectId: instance.projectId,
      dependencyChoices: instance.dependencyChoices,
      addresses: await this.addresses?.reserve(instance, snapshot),
    };
  }
}

/** Before anything is stopped, released or thrown away for a copy that can never be whole again. */
function assertWhole(
  { components }: StackSnapshot,
  { applications }: CopyRows,
): void {
  const there = new Set(
    applications
      .filter((a) => a.status !== ApplicationStatus.DELETING)
      .map((a) => a.componentName),
  );
  const gone = components.filter((c) => !there.has(c.name));
  if (!gone.length) return;
  const [were, them] = gone.length > 1 ? ['were', 'them'] : ['was', 'it'];
  throw new CannotGoOnError(
    `${named(gone.map((c) => c.label))} ${were} deleted from this temporary instance. Make a new one to have ${them} back.`,
  );
}
