import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HttpModule } from '@nestjs/axios';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OidcProviderAdminClient } from './services/oidc-provider-admin.service';
import { OidcIdentityBranding } from './services/oidc-identity-branding.service';
import { OidcLoginTextsClient } from './services/oidc-login-texts.client';
import { OidcIdentityDirectory } from './services/oidc-identity-directory.service';
import { OidcVisitorLoginClient } from './services/oidc-visitor-login.client';
import { OidcVisitorUpgradeClient } from './services/oidc-visitor-upgrade.client';
import { OidcSecondFactors } from './services/oidc-second-factors.service';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { UserEntity } from '../auth/entities/user.entity';

@Module({
  imports: [
    HttpModule.register({ timeout: 10000 }),
    ConfigModule,
    TypeOrmModule.forFeature([ClusterEntity, UserEntity]),
  ],
  providers: [
    OidcProviderAdminClient,
    OidcLoginTextsClient,
    OidcIdentityBranding,
    OidcIdentityDirectory,
    OidcVisitorLoginClient,
    OidcVisitorUpgradeClient,
    OidcSecondFactors,
  ],
  exports: [
    OidcProviderAdminClient,
    OidcIdentityBranding,
    OidcIdentityDirectory,
    OidcVisitorLoginClient,
    OidcVisitorUpgradeClient,
  ],
})
export class OidcModule {}
