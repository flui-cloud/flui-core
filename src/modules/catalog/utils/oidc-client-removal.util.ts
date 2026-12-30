import type { IdentityPoolResolver } from '../../app-identity/services/identity-pool.resolver';
import type { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  OidcProviderAdminClient,
  resolveProviderHost,
} from '../../oidc/services/oidc-provider-admin.service';
import type { CatalogInstallEntity } from '../entities/catalog-install.entity';

interface Deps {
  identityPools?: Pick<IdentityPoolResolver, 'whereabouts' | 'resolve'>;
  oidcProvider: Pick<OidcProviderAdminClient, 'deleteOidcApp'>;
}

/**
 * Takes back the client an install signs its users in with. Throws unless it
 * is gone; answers false when its server was given up for lost, so nobody can
 * ask it any more.
 */
export async function removeOidcClient(
  install: Pick<
    CatalogInstallEntity,
    'oidcAppId' | 'oidcProjectId' | 'identityInstallId'
  >,
  cluster: ClusterEntity | null,
  { identityPools, oidcProvider }: Deps,
): Promise<boolean> {
  const { oidcAppId, oidcProjectId, identityInstallId } = install;
  if (!oidcAppId || !oidcProjectId) return true;
  if (identityInstallId) {
    if (!identityPools) throw new Error('Its identity service is not known');
    const at = await identityPools.whereabouts(identityInstallId);
    if (at !== 'there') return at === 'gone';
    const { pool } = await identityPools.resolve(identityInstallId);
    await pool.deleteClient(oidcProjectId, oidcAppId);
    return true;
  }
  const pat = process.env.ZITADEL_SERVICE_ACCOUNT_PAT;
  if (!pat || !cluster?.masterIpAddress) {
    throw new Error('Flui has no access to its own sign-in service');
  }
  await oidcProvider
    .deleteOidcApp(pat, resolveProviderHost(cluster), oidcProjectId, oidcAppId)
    .catch((error: { response?: { status?: number } }) => {
      if (error?.response?.status !== 404) throw error;
    });
  return true;
}
