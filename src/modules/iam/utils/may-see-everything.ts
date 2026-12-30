import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  ceilingWithholds,
  hasApplicationLimits,
} from '../../auth/utils/credential-ceiling.util';
import { PolicyEngine } from '../interfaces/policy-engine.interface';
import { principalFromUser } from '../interfaces/iam.types';
import { holdsEverywhere } from './holds-everywhere';

/**
 * Whether this caller may use `permission` on everything the installation has,
 * for a route that a grant or a key narrowed to some of it also opens.
 */
export async function maySeeEverything(
  policy: PolicyEngine,
  user: AuthenticatedUser | undefined,
  permission: string,
): Promise<boolean> {
  return (
    !!user &&
    !hasApplicationLimits(user) &&
    !ceilingWithholds(user, permission) &&
    (await holdsEverywhere(policy, principalFromUser(user), permission))
  );
}
