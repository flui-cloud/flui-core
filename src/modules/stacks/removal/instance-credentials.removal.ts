import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AppIdentityService } from '../../app-identity/services/app-identity.service';
import { IdentityPoolResolver } from '../../app-identity/services/identity-pool.resolver';
import { ApiKeyEntity } from '../../auth/entities/api-key.entity';
import { closeSocketsOfKey } from '../../auth/utils/key-sockets.util';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { removeOidcClient } from '../../catalog/utils/oidc-client-removal.util';
import { ObjectStoreShareEntity } from '../../database-console/entities/object-store-share.entity';
import { RegistryCredentialsService } from '../../flui-registry/services/registry-credentials.service';
import { IamRoleBindingEntity } from '../../iam/entities/iam-role-binding.entity';
import { accessGrantsChanged } from '../../iam/services/access-grants-changed';
import { OidcProviderAdminClient } from '../../oidc/services/oidc-provider-admin.service';
import { plainly } from '../plain-reason';
import { Remain, RemovalScope, nameOf } from './removal-scope';

const CLIENT = 'sign-in client';

/**
 * What lets anybody in to an instance, or lets the instance in elsewhere. Only
 * what names the applications of the instance and nothing else: a key or a
 * grant that also covers something permanent is left as it is.
 */
@Injectable()
export class InstanceCredentialsRemoval {
  private readonly logger = new Logger(InstanceCredentialsRemoval.name);

  constructor(
    @InjectRepository(ApiKeyEntity)
    private readonly keys: Repository<ApiKeyEntity>,
    @InjectRepository(IamRoleBindingEntity)
    private readonly grants: Repository<IamRoleBindingEntity>,
    @InjectRepository(ObjectStoreShareEntity)
    private readonly shares: Repository<ObjectStoreShareEntity>,
    private readonly registry: RegistryCredentialsService,
    private readonly identity: AppIdentityService,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    private readonly identityPools: IdentityPoolResolver,
    private readonly oidcProvider: OidcProviderAdminClient,
  ) {}

  async clear(scope: RemovalScope): Promise<Remain[]> {
    const { instance, applications } = scope;
    if (!applications.length) return [];
    const ids = applications.map((app) => app.id);
    await this.revokeKeys(new Set(ids));
    // Grants name applications by slug, and one that ends with the code is never anything else's.
    await this.withdrawGrants(
      new Set(
        applications
          .map((app) => app.slug)
          .filter((slug) => slug.endsWith(`-${instance.code}`)),
      ),
    );
    await this.shares.update(
      { appId: In(ids), revokedAt: IsNull() },
      { revokedAt: new Date() },
    );
    for (const app of applications) {
      await this.registry.revokeForApplication(app.id);
    }
    return this.signInClients(scope);
  }

  private async signInClients({
    instance,
    cluster,
    applications,
    installs,
  }: RemovalScope): Promise<Remain[]> {
    const left = instance.remains.filter((r) => r.outside && r.kind === CLIENT);
    const tell = async (name: string, forget: () => Promise<boolean>) => {
      const client = {
        kind: CLIENT,
        name,
        where: 'the identity service it signed in with',
      };
      try {
        if (await forget()) return;
        left.push({
          ...client,
          outside: true,
          reason:
            'That service was on a cluster given up for lost, so Flui could not ask it.',
        });
      } catch (error) {
        left.push({
          ...client,
          reason: plainly(this.logger, `Sign-in of ${name} not removed`, error),
        });
      }
    };
    for (const app of applications) {
      await tell(nameOf(app), () => this.identity.forget(app.id));
    }
    for (const install of installs.filter((i) => i.oidcAppId)) {
      await tell(install.componentName ?? install.displayName, async () => {
        const { identityPools, oidcProvider } = this;
        const asked = await removeOidcClient(install, cluster, {
          identityPools,
          oidcProvider,
        });
        await this.installs.update(
          { id: install.id },
          { oidcAppId: null, oidcProjectId: null },
        );
        return asked;
      });
    }
    return left;
  }

  private async revokeKeys(own: ReadonlySet<string>): Promise<void> {
    const keys = await this.keys.find({
      where: { revoked: false, applicationIds: Not(IsNull()) },
    });
    for (const key of keys) {
      if (key.projectIds?.length || !onlyIn(own, key.applicationIds)) continue;
      await this.keys.update({ id: key.id }, { revoked: true });
      closeSocketsOfKey(key.id);
    }
  }

  private async withdrawGrants(own: ReadonlySet<string>): Promise<void> {
    const grants = (
      await this.grants.find({ where: { scopeType: 'selector' } })
    ).filter((grant) => onlyIn(own, grant.selector?.slugs));
    if (!grants.length) return;
    await this.grants.delete({ id: In(grants.map((grant) => grant.id)) });
    accessGrantsChanged();
  }
}

function onlyIn(
  own: ReadonlySet<string>,
  named: string[] | null | undefined,
): boolean {
  return !!named?.length && named.every((one) => own.has(one));
}
