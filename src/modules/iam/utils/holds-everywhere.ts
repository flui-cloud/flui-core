import { PolicyEngine } from '../interfaces/policy-engine.interface';
import { IamPrincipal } from '../interfaces/iam.types';

/**
 * Whether the principal holds `permission` everywhere. A grant narrowed to an
 * application, a project or a cluster says what somebody may do there, and is
 * no answer for a request that names none of them.
 */
export async function holdsEverywhere(
  policy: PolicyEngine,
  principal: IamPrincipal,
  permission: string,
): Promise<boolean> {
  const access = await policy.resolveAccess(principal);
  return access.isAdmin || access.globalPermissions.has(permission);
}
