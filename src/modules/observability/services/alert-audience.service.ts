import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import {
  PrincipalAccess,
  principalFromUser,
} from '../../iam/interfaces/iam.types';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { USER_KIND, UserEntity } from '../../auth/entities/user.entity';
import {
  carriesAdminReach,
  ceilingWithholds,
  hasApplicationLimits,
} from '../../auth/utils/credential-ceiling.util';
import {
  LOGIN_ATTEMPTS_ALERT,
  NEW_ADDRESS_ALERT,
  WITHOUT_CERTIFICATE_ALERT,
} from '../../security/node-access/node-access.core';

const NODE_ACCESS_ALERTS = new Set([
  NEW_ADDRESS_ALERT,
  WITHOUT_CERTIFICATE_ALERT,
  LOGIN_ATTEMPTS_ALERT,
]);

/**
 * The permissions, held across the whole installation, of whoever acts on an
 * alert nobody owns: the same ones its page asks. A sign-in to a node is also
 * the Access section's business, where an address is marked as known.
 */
export function permissionsToHear(alertname: string): string[] {
  return NODE_ACCESS_ALERTS.has(alertname)
    ? [IAM_PERMISSION.CLUSTER_MANAGE, IAM_PERMISSION.IAM_ASSIGN_ROLE]
    : [IAM_PERMISSION.CLUSTER_MANAGE];
}

/**
 * Only a grant that covers the installation counts. One scoped to a project or
 * an application, or the read-only sight of a section a demo guest holds, says
 * nothing about nodes; and a guest never hears another tenant's world.
 */
export function hears(access: PrincipalAccess, permissions: string[]): boolean {
  if (access.isAdmin) return true;
  if (access.isSandbox) return false;
  return permissions.some((p) => access.globalPermissions.has(p));
}

export interface MailRecipient {
  id: string;
  email: string;
}

/** Who hears about what no application owns: a node, a disk, a sign-in. */
@Injectable()
export class AlertAudienceService {
  constructor(
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
  ) {}

  /**
   * For a signed-in person: their token's roles count, as they do on the page. A
   * key made for a part of the installation has no word on the rest of it.
   */
  async mayHear(
    user: AuthenticatedUser | undefined,
    alertname: string,
  ): Promise<boolean> {
    if (!user?.userId || hasApplicationLimits(user)) return false;
    if (carriesAdminReach(user)) return true;
    const permissions = permissionsToHear(alertname).filter(
      (p) => !ceilingWithholds(user, p),
    );
    if (permissions.length === 0) return false;
    const access = await this.policy.resolveAccess({
      ...principalFromUser(user),
      isAdmin: false,
    });
    return hears(access, permissions);
  }

  /**
   * The addresses an email goes to: administrators, and whoever holds the area
   * by a grant recorded here. A role granted only in the identity provider
   * exists in a person's token, so it reaches the bell of a signed-in session
   * but cannot be looked up for an email.
   */
  async mailRecipients(alertname: string): Promise<MailRecipient[]> {
    const people = await this.hearers(alertname);
    return people.flatMap(({ id, email }) => (email ? [{ id, email }] : []));
  }

  /** The same people, by id: whether or not they are signed in now. */
  async recipients(alertname: string): Promise<string[]> {
    return (await this.hearers(alertname)).map((p) => p.id);
  }

  private async hearers(alertname: string): Promise<UserEntity[]> {
    const permissions = permissionsToHear(alertname);
    const people = await this.users.find({
      where: { blockedAt: IsNull(), kind: USER_KIND.PERSON },
      select: { id: true, email: true, isAdmin: true, role: true },
    });
    const out: UserEntity[] = [];
    for (const person of people) {
      const access = await this.policy.resolveAccess({
        userId: person.id,
        email: person.email,
        role: person.role,
        isAdmin: person.isAdmin,
      });
      if (hears(access, permissions)) out.push(person);
    }
    return out;
  }
}
