import { Repository } from 'typeorm';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../../sandbox/entities/sandbox-tenant.entity';

/**
 * Why a guest's application may not be deployed where it is, or null.
 *
 * A guest's applications live in the area the guest holds now and nowhere else:
 * the area is where its fences (pod security, quota, isolation) are. A guest
 * keeps the rows of areas that expired, so only the claimed one counts.
 */
export async function claimedAreaOf(
  app: { userId?: string | null },
  tenants: Pick<Repository<SandboxTenantEntity>, 'findOne'>,
): Promise<SandboxTenantEntity | null> {
  if (!app.userId) return null;
  return tenants.findOne({
    where: { userId: app.userId, state: SandboxTenantState.CLAIMED },
  });
}

export function areaRefusal(
  app: { k8sNamespace?: string | null },
  area: SandboxTenantEntity | null,
): string | null {
  if (!area || area.namespace === app.k8sNamespace) return null;
  return `A demo guest's application runs only in its own area, not in ${app.k8sNamespace}`;
}

export async function guestAreaRefusal(
  app: { userId?: string | null; k8sNamespace?: string | null },
  tenants: Pick<Repository<SandboxTenantEntity>, 'findOne'>,
): Promise<string | null> {
  return areaRefusal(app, await claimedAreaOf(app, tenants));
}
