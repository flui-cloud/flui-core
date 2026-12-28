import { Inject, Injectable } from '@nestjs/common';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { ApplicationsRepository } from '../applications/repositories/applications.repository';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  carriesAdminReach,
  ceilingWithholds,
} from '../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../iam/interfaces/policy-engine.interface';
import { principalFromUser } from '../iam/interfaces/iam.types';
import { InboxItemEntity } from './entities/inbox-item.entity';
import { INBOX_KIND } from './inbox.core';

/**
 * Being told something once is not a right to go on reading it: every listing
 * asks again what this person may see now.
 */
@Injectable()
export class InboxReachService {
  constructor(
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    private readonly access: ApplicationAccessService,
    private readonly applications: ApplicationsRepository,
  ) {}

  async readableBy(
    user: AuthenticatedUser,
    items: InboxItemEntity[],
  ): Promise<InboxItemEntity[]> {
    const [holds, applications] = await Promise.all([
      this.installationWide(user, items),
      this.applicationsOf(user, items),
    ]);
    const limited = !!(user.applicationIds?.length || user.projectIds?.length);
    return items.filter(
      (i) =>
        holds(i.needs) &&
        applications(i) &&
        !(limited && !i.applicationId) &&
        !ceilingWithholds(
          user,
          i.applicationId
            ? IAM_PERMISSION.APP_READ
            : IAM_PERMISSION.CLUSTER_READ,
        ),
    );
  }

  private async installationWide(
    user: AuthenticatedUser,
    items: InboxItemEntity[],
  ): Promise<(needs: string[] | null) => boolean> {
    if (carriesAdminReach(user) || items.every((i) => !i.needs)) {
      return () => true;
    }
    const access = await this.policy.resolveAccess(principalFromUser(user));
    return (needs) => {
      if (!needs) return true;
      const within = needs.filter((p) => !ceilingWithholds(user, p));
      if (needs.length > 0 && within.length === 0) return false;
      if (access.isAdmin) return true;
      if (access.isSandbox) return false;
      return within.some((p) => access.globalPermissions.has(p));
    };
  }

  /**
   * An application that is gone has no reader left to check, so only what the
   * person did there themselves stays.
   */
  private async applicationsOf(
    user: AuthenticatedUser,
    items: InboxItemEntity[],
  ): Promise<(item: InboxItemEntity) => boolean> {
    const ids = [
      ...new Set(items.map((i) => i.applicationId).filter((id) => id !== null)),
    ];
    if (ids.length === 0) return () => true;
    const there = await this.applications.findByIdsLite(ids);
    const readable = new Set(
      (await this.access.filterReadable(user, there)).map((a) => a.id),
    );
    const known = new Set(there.map((a) => a.id));
    return ({ applicationId, kind }) => {
      if (!applicationId || readable.has(applicationId)) return true;
      if (known.has(applicationId)) return false;
      return kind === INBOX_KIND.OPERATION || kind === INBOX_KIND.REQUEST;
    };
  }
}
