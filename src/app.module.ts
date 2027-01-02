import { Module, OnModuleInit, Logger } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { migrations } from './migrations';
import { AccessModule } from './modules/access/access.module';
import { AuditModule } from './modules/audit/audit.module';
import { IdentityConsoleModule } from './modules/identity-console/identity-console.module';
import { AdoptionModule } from './modules/adoption/adoption.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { entities } from './config/entities';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InstancesModule } from './modules/instances/instances.moduel';
import { ManagementModule } from './modules/management/management.module';
import { InferenceModule } from './modules/inference/inference.module';
import { ModelAccessModule } from './modules/model-access/model-access.module';
import { MailModule } from './modules/mail/mail.module';
import { AppIdentityModule } from './modules/app-identity/app-identity.module';
import { MessagingModule } from './modules/messaging/messaging.module';
import { DbImportModule } from './modules/db-import/db-import.module';
import { DataCapabilitiesModule } from './modules/data-capabilities/data-capabilities.module';
import { InboxModule } from './modules/inbox/inbox.module';
import { DashboardContractModule } from './common/dashboard-contract/dashboard-contract.module';
import { WorkspacesModule } from './modules/workspaces/workspaces.module';
import { OperatorsModule } from './modules/operators/operators.module';
import { PushModule } from './modules/push/push.module';
import { AssistantModule } from './modules/assistant/assistant.module';
import { McpModule } from './modules/mcp/mcp.module';
import { InfrastructureModule } from './modules/infrastructure/infrastructure.module';
import { BullModule } from '@nestjs/bull';
import { ScheduleModule } from '@nestjs/schedule';
import { LeadershipModule } from './modules/common/leadership/leadership.module';
import { API_APPLICATION_NAME } from './common/instance/api-instance';
import { boolOr } from './config/migrations-once';
import { TerminalModule } from './modules/terminal/terminal.module';
import { RepositoriesModule } from './modules/repositories/repositories.module';
import { CredentialsModule } from './modules/credentials/credentials.module';
import { ImagesModule } from './modules/images/images.module';
import { CacheModule } from './modules/common/cache/cache.module';
import { ObservabilityModule } from './modules/observability/observability.module';
import { HealthModule } from './modules/common/health/health.module';
import { StartupHealthCheckService } from './modules/common/health/startup-health-check.service';
import { DnsModule } from './modules/dns/dns.module';
import { ApplicationsModule } from './modules/applications/applications.module';
import { AppBuildsModule } from './modules/app-builds/app-builds.module';
import { AuthModule } from './modules/auth/auth.module';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard';
import { IamModule } from './modules/iam/iam.module';
import { AccountModule } from './modules/account/account.module';
import { SandboxModule } from './modules/sandbox/sandbox.module';
import { SandboxFenceGuard } from './modules/sandbox/guards/sandbox-fence.guard';
import { SandboxGateModule } from './modules/sandbox/gate/sandbox-slot-gate';
import { EgressApiModule } from './modules/infrastructure/egress/egress-api.module';
import { PermissionsGuard } from './modules/iam/guards/permissions.guard';
import { SectionAccessGuard } from './modules/iam/guards/section-access.guard';
import { ActionCycleGuard } from './modules/action-cycle/action-cycle.guard';
import { ActionCycleModule } from './modules/action-cycle/action-cycle.module';
import { CommandReplayModule } from './modules/action-cycle/commands/command-replay.module';
import { OperatingContextModule } from './modules/operating-context/operating-context.module';
import { PreviewBuildsModule } from './modules/preview-builds/preview-builds.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { ImageRegistryModule } from './modules/image-registry/image-registry.module';
import { FluiRegistryModule } from './modules/flui-registry/flui-registry.module';
import { TemplatesModule } from './modules/templates/templates.module';
import { ScalingModule } from './modules/scaling/scaling.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { AuthzModule } from './modules/authz/authz.module';
import { BackupsModule } from './modules/backups/backups.module';
import { InstallationReleaseModule } from './modules/installation-release/installation-release.module';
import { FleetModule } from './modules/fleet/fleet.module';
import { ProblemsModule } from './modules/problems/problems.module';
import { LogsModule } from './modules/logs/logs.module';
import { DbLifecycleModule } from './modules/db-lifecycle/db-lifecycle.module';
import { PostgresHaModule } from './modules/postgres-ha/postgres-ha.module';
import { ReplicatedVolumesModule } from './modules/replicated-volumes/replicated-volumes.module';
import { ClusterHaModule } from './modules/cluster-ha/cluster-ha.module';
import { NetworkSpeedModule } from './modules/network-speed/network-speed.module';
import { StorageModule } from './modules/storage/storage.module';
import { AppMigrationModule } from './modules/app-migration/app-migration.module';
import { FullMigrationModule } from './modules/full-migration/full-migration.module';
import { VisualizationsModule } from './modules/visualizations/visualizations.module';
import { TopologyModule } from './modules/topology/topology.module';
import { DatabaseConsoleModule } from './modules/database-console/database-console.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { InstanceRemovalModule } from './modules/stacks/instance-removal.module';
import { StacksModule } from './modules/stacks/stacks.module';
import { DemoModule } from './modules/demo/demo.module';
import { MaskModule } from './modules/mask/mask.module';
import { PlatformUpdatesModule } from './modules/platform-updates/platform-updates.module';
import { NameServersModule } from './modules/name-servers/name-servers.module';
import { PlatformDatabasesModule } from './modules/platform-databases/platform-databases.module';
import { NodeMaintenanceModule } from './modules/node-maintenance/node-maintenance.module';
import { SshAccessModule } from './modules/ssh-access/ssh-access.module';
import { CaRotationModule } from './modules/access/ca-rotation/ca-rotation.module';
import { StatusReportModule } from './modules/status-report/status-report.module';
import { SecurityModule } from './modules/security/security.module';
import { LeftoversModule } from './modules/leftovers/leftovers.module';
import { AttachedServicesModule } from './modules/attached-services/attached-services.module';
import { QueueIntakeModule } from './common/queues/queue-intake.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    CacheModule,
    QueueIntakeModule,
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',
        host: configService.get('DB_HOST', 'localhost'),
        port: configService.get('DB_PORT', 5432),
        username: configService.get('DB_USERNAME', 'developer'),
        password: configService.get('DB_PASSWORD'),
        database: configService.get('DB_NAME', 'myapp_dev'),
        extra: {
          options: '-c timezone=UTC',
          application_name: API_APPLICATION_NAME,
          max: Number(configService.get('DB_POOL_MAX', 10)) || 10,
          connectionTimeoutMillis: 30_000,
        },
        entities,
        // Prod aligns the schema through versioned migrations run at boot;
        // synchronize (auto-DDL) is dev-only — in prod it can drop/alter
        // destructively and drifts silently when the image adds columns.
        //
        // Both are overridable because NODE_ENV alone cannot express the case
        // that matters most here: a developer's API, which is `development` by
        // every other measure, pointed at an instance's real database through
        // `flui dev tunnel`. Auto-DDL against that database would rewrite a
        // live schema to match a working tree, and boot-time migrations would
        // apply a change the deployed image does not yet know how to read.
        synchronize: boolOr(
          configService.get<string>('DB_SYNCHRONIZE'),
          configService.get('NODE_ENV') !== 'production',
        ),
        migrationsRun:
          process.env.FLUI_MIGRATIONS_DONE_AT_BOOT !== 'true' &&
          boolOr(
            configService.get<string>('DB_MIGRATIONS_RUN'),
            configService.get('NODE_ENV') === 'production',
          ),
        migrations,
      }),
      inject: [ConfigService],
    }),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        prefix: configService.get('BULL_PREFIX') || undefined,
        redis: {
          host: configService.get('REDIS_HOST', 'localhost'),
          port: configService.get('REDIS_PORT', 6379),
          password: configService.get('REDIS_PASSWORD'),
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          retryStrategy: (times: number) => Math.min(times * 200, 5000),
        },
      }),
      inject: [ConfigService],
    }),
    AccessModule,
    AuditModule,
    AdoptionModule,
    InstancesModule,
    ManagementModule,
    InferenceModule,
    ModelAccessModule,
    MailModule,
    AppIdentityModule,
    MessagingModule,
    DbImportModule,
    DataCapabilitiesModule,
    IdentityConsoleModule,
    AssistantModule,
    InboxModule,
    PushModule,
    OperatorsModule,
    WorkspacesModule,
    DashboardContractModule,
    McpModule,
    InfrastructureModule,
    TerminalModule,
    RepositoriesModule,
    CredentialsModule,
    ImagesModule,
    ObservabilityModule,
    DnsModule,
    ApplicationsModule,
    AppBuildsModule,
    WebhooksModule,
    PreviewBuildsModule,
    ImageRegistryModule,
    FluiRegistryModule,
    TemplatesModule,
    HealthModule,
    AuthModule,
    ScalingModule,
    CatalogModule,
    AuthzModule,
    StorageModule,
    BackupsModule,
    InstallationReleaseModule,
    FleetModule,
    ProblemsModule,
    LogsModule,
    DbLifecycleModule,
    PostgresHaModule,
    ReplicatedVolumesModule,
    ClusterHaModule,
    NetworkSpeedModule,
    AppMigrationModule,
    FullMigrationModule,
    DemoModule,
    VisualizationsModule,
    TopologyModule,
    DatabaseConsoleModule,
    IamModule,
    AccountModule,
    ProjectsModule,
    StacksModule,
    InstanceRemovalModule,
    SandboxModule,
    // The global fence records guest activity through it.
    SandboxGateModule,
    EgressApiModule,
    ActionCycleModule,
    OperatingContextModule,
    MaskModule,
    PlatformUpdatesModule,
    NameServersModule,
    PlatformDatabasesModule,
    NodeMaintenanceModule,
    SshAccessModule,
    CaRotationModule,
    StatusReportModule,
    SecurityModule,
    // Above applications and catalog both, so `deploy.services[]` can provision
    // a building block without either importing the other.
    AttachedServicesModule,
    LeftoversModule,
    ScheduleModule.forRoot(),
    LeadershipModule,
    CommandReplayModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // Runs before the permission and section gates: a sandbox guest is refused at
    // the door of an area, not at the ownership check inside it.
    {
      provide: APP_GUARD,
      useClass: SandboxFenceGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PermissionsGuard,
    },
    {
      provide: APP_GUARD,
      useClass: SectionAccessGuard,
    },
    // Fifth, and last of the global chain, on purpose: by the time an agent's
    // request reaches the action cycle the fence has decided the route is
    // callable at all and IAM has decided the person may. A concession can
    // therefore only ever remove the *pause* on something already permitted —
    // it cannot widen a boundary.
    //
    // "Last" means last among these. `AppAccessGuard` is applied per controller
    // with `@UseGuards`, and Nest runs global guards before controller ones, so
    // the resource-level answer arrives *after* this. The invariant survives —
    // a concession removes the pause and that guard still refuses what the
    // caller may not touch — but a request can be raised for a resource the
    // agent would have been refused anyway, and a person can be asked to allow
    // something that then answers 403.
    {
      provide: APP_GUARD,
      useClass: ActionCycleGuard,
    },
  ],
})
export class AppModule implements OnModuleInit {
  private readonly logger = new Logger(AppModule.name);

  constructor(
    private readonly startupHealthCheckService: StartupHealthCheckService,
  ) {}

  async onModuleInit() {
    const result = await this.startupHealthCheckService.performStartupChecks();

    if (!result.success) {
      this.logger.error(result.errorMessage);
      process.exit(1);
    }
  }
}
