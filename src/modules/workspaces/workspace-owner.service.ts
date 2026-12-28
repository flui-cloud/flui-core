import { Inject, Injectable } from '@nestjs/common';
import { CommandPrincipalService } from '../action-cycle/commands/command-principal.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { principalFromUser } from '../iam/interfaces/iam.types';
import { WorkspaceEntity } from './entities/workspace.entity';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../iam/interfaces/policy-engine.interface';

/**
 * Whether a person may have a Workspace: whoever may already create an
 * application may already run a program of their choice here, and nobody else.
 */
@Injectable()
export class WorkspaceOwnerService {
  constructor(
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    private readonly people: CommandPrincipalService,
  ) {}

  async mayUse(user: AuthenticatedUser): Promise<boolean> {
    const held = await this.policy.getEffectivePermissions(
      principalFromUser(user),
    );
    return held.includes(IAM_PERMISSION.APP_CREATE);
  }

  /** As they are now, while they are not here. Null once they may not. */
  async current(
    workspace: Pick<WorkspaceEntity, 'ownerUserId' | 'ownerRoles'>,
  ): Promise<AuthenticatedUser | null> {
    if (!workspace.ownerUserId) return null;
    try {
      const owner = await this.people.resolve({
        userId: workspace.ownerUserId,
        kind: 'user',
        roles: workspace.ownerRoles ?? {},
      });
      return (await this.mayUse(owner)) ? owner : null;
    } catch {
      return null;
    }
  }
}
