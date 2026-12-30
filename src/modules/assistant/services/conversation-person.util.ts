import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { actorFromRequest } from '../../auth/utils/actor.util';
import { hasApplicationLimits } from '../../auth/utils/credential-ceiling.util';

export const AGENT_MAY_NOT_READ_CHATS_CODE = 'AGENT_MAY_NOT_READ_CHATS';

export type PersonRequest = Request & { user: AuthenticatedUser };

/** A chat can hold anything its owner looked at, more than an agent of theirs was given. */
export function personOnly(req: PersonRequest): AuthenticatedUser {
  const actor = actorFromRequest(
    req as unknown as Parameters<typeof actorFromRequest>[0],
  );
  if (actor.kind === 'agent' || hasApplicationLimits(req.user)) {
    throw new ForbiddenException({
      statusCode: 403,
      code: AGENT_MAY_NOT_READ_CHATS_CODE,
      message:
        'An agent or a limited key cannot read or change the chats of the person.',
    });
  }
  return req.user;
}
