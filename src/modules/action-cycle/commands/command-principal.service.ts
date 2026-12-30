import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApiKeyEntity } from '../../auth/entities/api-key.entity';
import { IdentityRole, UserEntity } from '../../auth/entities/user.entity';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { refuseIfBlocked } from '../../auth/utils/user-presence.util';
import { CommandRequester, isUuid } from './command.core';

type Roles = Record<string, Record<string, string>>;

/** Roles held both when the agent asked and when the person decided. */
export function rolesHeldThroughout(
  asked: Roles | undefined,
  decided: Roles | null | undefined,
): Roles {
  if (!decided) return asked ?? {};
  return Object.fromEntries(
    Object.entries(asked ?? {}).filter(
      // An agent's ceiling is not something the person deciding would hold.
      ([role]) => role.startsWith('mcp:') || role in decided,
    ),
  );
}

/**
 * The person and the credential a command acts for, read again when it runs.
 * Nothing is kept that could authenticate them, so a key revoked or a person
 * removed after the yes stops the command here.
 */
@Injectable()
export class CommandPrincipalService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    @InjectRepository(ApiKeyEntity)
    private readonly keys: Repository<ApiKeyEntity>,
  ) {}

  async resolve(
    requester: CommandRequester,
    deciderRoles?: Roles | null,
  ): Promise<AuthenticatedUser> {
    const user = isUuid(requester.userId)
      ? await this.users.findOne({ where: { id: requester.userId } })
      : null;
    if (!user) throw new ForbiddenException('The person who asked is gone.');
    refuseIfBlocked(user);
    const base = {
      userId: user.id,
      email: user.email,
      role: user.role ?? IdentityRole.USER,
      isAdmin: user.isAdmin,
    };
    if (!isUuid(requester.keyId)) {
      return {
        ...base,
        roles: rolesHeldThroughout(requester.roles, deciderRoles),
        scopes: requester.scopes,
      };
    }
    const key = await this.keys.findOne({ where: { id: requester.keyId } });
    if (
      !key ||
      key.revoked ||
      key.userId !== user.id ||
      (key.expiresAt && key.expiresAt < new Date())
    ) {
      throw new ForbiddenException(
        'The key that asked for this was revoked or has expired.',
      );
    }
    if (key.pausedAt) {
      throw new ForbiddenException('The Operator that asked is suspended.');
    }
    return {
      ...base,
      roles: {},
      scopes: key.scopes ?? undefined,
      applicationIds: key.applicationIds ?? undefined,
      projectIds: key.projectIds ?? undefined,
      temporaryInstancesOnly: key.temporaryInstancesOnly ?? undefined,
    };
  }

  async keyName(keyId: string | undefined): Promise<string | undefined> {
    if (!isUuid(keyId)) return undefined;
    const key = await this.keys.findOne({ where: { id: keyId } });
    return key?.name;
  }
}
