import { Injectable } from '@nestjs/common';
import {
  ApplicationAccessService,
  InstanceAct,
} from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { StackEntity } from '../entities/stack.entity';
import { stackConflict } from '../stack-errors';
import { ActingPersonService } from './acting-person.service';
import { PREVIEWS_NEED_A_PERSON_CODE } from './preview-settings.core';

/** Who Flui will act as, later and by itself. */
@Injectable()
export class PreviewPersonService {
  constructor(
    private readonly access: ApplicationAccessService,
    private readonly people: ActingPersonService,
  ) {}

  /**
   * In whose name it will be done. Both have to be allowed: the credential that
   * asks now, and the person as Flui will find them later, without their sign-in.
   */
  async person(
    user: AuthenticatedUser,
    stack: StackEntity,
    clusterId: string,
    acts: InstanceAct[],
  ): Promise<string> {
    const userId = ownerUserIdFor(user.userId);
    const person = await this.people.find(userId);
    const target = {
      projectId: stack.projectId,
      clusterId,
      requestedBy: userId,
    };
    for (const act of acts) {
      await this.access.assertCanOnInstance(user, act, target);
    }
    if (acts.includes('create')) {
      await this.access.assertCanCreate(user, { ...target, inInstance: true });
    }
    const allowed =
      person &&
      (
        await Promise.all(
          acts.map((act) => this.access.canOnInstance(person, act, target)),
        )
      ).every(Boolean);
    if (allowed) return userId;
    throw stackConflict(
      PREVIEWS_NEED_A_PERSON_CODE,
      person
        ? 'Flui does this later, in your name, and what it has on record does not allow you to. A role given only by your sign-in does not count then: ask an administrator to give you access to this project in Flui.'
        : 'Flui does this later, in the name of a person. Sign in as one to ask for it.',
    );
  }
}
