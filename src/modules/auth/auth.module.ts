import { BootstrapAdminController } from './controllers/bootstrap-admin.controller';
import { BootstrapAdminPasswordService } from './services/bootstrap-admin-password.service';
import { sharedThrottlerStorage } from '../../common/throttling/redis-throttler.storage';
import { MailModule } from '../mail/mail.module';
import { DemoSignInService } from './services/demo-sign-in.service';
import { SandboxSignInController } from './controllers/sandbox-sign-in.controller';
import { SandboxGateModule } from '../sandbox/gate/sandbox-slot-gate';
import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { resolveJwtSecret } from './utils/jwt-secret.util';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtStrategy } from './strategies/jwt.strategy';
import { LocalJwtStrategy } from './strategies/local-jwt.strategy';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { LentKeyGuard } from './guards/lent-key.guard';
import { AdminGuard } from './guards/admin.guard';
import { WsAuthModule } from './ws-auth.module';
import { WebSessionController } from './controllers/web-session.controller';
import { AuthController } from './controllers/auth.controller';
import { ApiKeysController } from './controllers/api-keys.controller';
import { AgentSkillController } from './controllers/agent-skill.controller';
import { UserEntity } from './entities/user.entity';
import { RefreshTokenEntity } from './entities/refresh-token.entity';
import { ApiKeyEntity } from './entities/api-key.entity';
import { LocalAuthService } from './services/local-auth.service';
import { OidcProfileSyncService } from './services/oidc-profile-sync.service';
import { ApiKeyService } from './services/api-key.service';
import { SandboxVisitorEntity } from '../sandbox/entities/sandbox-visitor.entity';
import { ApiKeyStrategy } from './strategies/api-key.strategy';
import { OidcModule } from '../oidc/oidc.module';
import { OidcIdentityBranding } from '../oidc/services/oidc-identity-branding.service';
import { OidcIdentityDirectory } from '../oidc/services/oidc-identity-directory.service';
import { OidcBootstrapService } from './services/oidc-bootstrap.service';
import { AgentIdentityService } from './services/agent-identity.service';
import { AgentIdentitiesController } from './controllers/agent-identities.controller';
import { PROVIDER_ADMIN_CONTEXT } from './interfaces/provider-admin-context';
import {
  OidcBootstrapProcessor,
  OIDC_BOOTSTRAP_QUEUE,
} from './processors/oidc-bootstrap.processor';
import { OidcBootstrapSeeder } from './seeders/oidc-bootstrap.seeder';
import { LocalIdentityDirectory } from './services/local-identity-directory.service';
import { LocalIdentityBranding } from './services/local-identity-branding.service';
import { UserManagementService } from './services/user-management.service';
import { UserManagementController } from './controllers/user-management.controller';
import { BrandingController } from './controllers/branding.controller';
import { IDENTITY_DIRECTORY } from './interfaces/identity-directory.interface';
import { IDENTITY_BRANDING } from './interfaces/identity-branding.interface';
import { AdminSeeder } from './seeders/admin.seeder';
import { BootstrapSeeder } from './seeders/bootstrap.seeder';
import { ConfigureAuthModeService } from '../dns/services/configure-auth-mode.service';
import { IamModule } from '../iam/iam.module';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { NodeBillableIntervalEntity } from '../infrastructure/clusters/entities/node-billable-interval.entity';
import { VolumeBillableIntervalEntity } from '../infrastructure/clusters/entities/volume-billable-interval.entity';
import { BillingIntervalsService } from '../infrastructure/clusters/services/billing-intervals.service';
import { ApiTokenEntity } from '../access/entities/api-token.entity';
import { ProviderConfigurationEntity } from '../management/entities/provider-configuration.entity';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { FirewallEntity } from '../infrastructure/firewalls/entities/firewall.entity';
import { VNetEntity } from '../infrastructure/vnets/entities/vnet.entity';
import { VNetSubnetEntity } from '../infrastructure/vnets/entities/vnet-subnet.entity';
import { IamGroupEntity } from '../iam/entities/iam-group.entity';
import { IamRoleBindingEntity } from '../iam/entities/iam-role-binding.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { ApplicationsModule } from '../applications/applications.module';
import { AccessModule } from '../access/access.module';
import { FirewallsModule } from '../infrastructure/firewalls/firewalls.module';
import { DashboardConfigModule } from '../platform-updates/web-config/dashboard-config.module';

@Module({
  imports: [
    ConfigModule,
    MailModule,
    WsAuthModule,
    SandboxGateModule,
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60000, limit: 100 }],
      storage: sharedThrottlerStorage(),
    }),
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: resolveJwtSecret(config),
        signOptions: { expiresIn: '15m', algorithm: 'HS256' },
      }),
      inject: [ConfigService],
    }),
    TypeOrmModule.forFeature([
      UserEntity,
      RefreshTokenEntity,
      ApiKeyEntity,
      ClusterEntity,
      ClusterNodeEntity,
      NodeBillableIntervalEntity,
      VolumeBillableIntervalEntity,
      ApiTokenEntity,
      ProviderConfigurationEntity,
      ApplicationEntity,
      FirewallEntity,
      VNetEntity,
      VNetSubnetEntity,
      IamRoleBindingEntity,
      IamGroupEntity,
      SandboxVisitorEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
    DashboardConfigModule,
    ApplicationsModule,
    AccessModule,
    FirewallsModule,
    BullModule.registerQueue({ name: OIDC_BOOTSTRAP_QUEUE }),
    OidcModule,
    IamModule,
  ],
  providers: [
    DemoSignInService,
    JwtStrategy,
    LocalJwtStrategy,
    ApiKeyStrategy,
    ApiKeyService,
    JwtAuthGuard,
    LentKeyGuard,
    AdminGuard,
    LocalAuthService,
    OidcProfileSyncService,
    AdminSeeder,
    BootstrapSeeder,
    BillingIntervalsService,
    ConfigureAuthModeService,
    OidcBootstrapService,
    { provide: PROVIDER_ADMIN_CONTEXT, useExisting: OidcBootstrapService },
    AgentIdentityService,
    OidcBootstrapProcessor,
    OidcBootstrapSeeder,
    LocalIdentityDirectory,
    LocalIdentityBranding,
    UserManagementService,
    BootstrapAdminPasswordService,
    {
      provide: IDENTITY_DIRECTORY,
      useFactory: (
        oidcImpl: OidcIdentityDirectory,
        localImpl: LocalIdentityDirectory,
      ) => (process.env.AUTH_MODE === 'local' ? localImpl : oidcImpl),
      inject: [OidcIdentityDirectory, LocalIdentityDirectory],
    },
    {
      provide: IDENTITY_BRANDING,
      useFactory: (
        oidcImpl: OidcIdentityBranding,
        localImpl: LocalIdentityBranding,
      ) => (process.env.AUTH_MODE === 'local' ? localImpl : oidcImpl),
      inject: [OidcIdentityBranding, LocalIdentityBranding],
    },
  ],
  controllers: [
    AuthController,
    WebSessionController,
    BootstrapAdminController,
    ApiKeysController,
    AgentSkillController,
    AgentIdentitiesController,
    UserManagementController,
    BrandingController,
    SandboxSignInController,
  ],
  exports: [
    PassportModule,
    JwtAuthGuard,
    AdminGuard,
    ApiKeyService,
    ApiKeyStrategy,
    OidcBootstrapService,
    AgentIdentityService,
    IDENTITY_DIRECTORY,
    // Exported for the sandbox reaper, which takes a person apart too and now
    // shares this service's binding cleanup instead of writing its own.
    UserManagementService,
    DemoSignInService,
  ],
})
export class AuthModule {}
