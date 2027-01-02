import { InboxItemEntity } from '../modules/inbox/entities/inbox-item.entity';
import { WorkspaceCopyEntity } from '../modules/workspaces/entities/workspace-copy.entity';
import { WorkspaceEntity } from '../modules/workspaces/entities/workspace.entity';
import { WorkspaceJobEntity } from '../modules/workspaces/entities/workspace-job.entity';
import { WorkspaceJobRunEntity } from '../modules/workspaces/entities/workspace-job-run.entity';
import { WorkspaceProjectEntity } from '../modules/workspaces/entities/workspace-project.entity';
import { WorkspaceUseEntity } from '../modules/workspaces/entities/workspace-use.entity';
import { OperatorRunEntity } from '../modules/operators/entities/operator-run.entity';
import { OperatorEntity } from '../modules/operators/entities/operator.entity';
import { EmailDailyEntity } from '../modules/observability/emails/email-daily.entity';
import { EmailDigestEntity } from '../modules/observability/emails/email-digest.entity';
import { EmailMuteEntity } from '../modules/observability/emails/email-mute.entity';
import { NotificationSettingEntity } from '../modules/observability/emails/notification-setting.entity';
import { NotificationChoiceEntity } from '../modules/push/notification-choice.entity';
import { NotificationTopicEntity } from '../modules/push/notification-topic.entity';
import { ProviderOperationEntity } from '../modules/providers/module-host/provider-operation.entity';
import { ProviderInstallationEntity } from '../modules/providers/module-host/provider-installation.entity';
import { PushDeviceEntity } from '../modules/push/push-device.entity';
import { AssistantConversationEntity } from '../modules/assistant/entities/assistant-conversation.entity';
import {
  WebSessionEntity,
  WebSignInEntity,
} from '../modules/auth/web-session/web-session.entity';
// Single source of truth for the primary connection's entity set.
// Imported by BOTH app.module (TypeOrmModule.forRoot) and config/data-source
// (TypeORM CLI). Keeping one list prevents the drift that silently broke
// migration:generate — the CLI data-source used to lag app.module and emit
// bogus diffs. Add new entities here only.

import { SSHKeyEntity } from '../modules/access/entities/ssh-key.entity';
import { ProviderCredentialsEntity } from '../modules/access/entities/credentials.entity';
import { ApiTokenEntity } from '../modules/access/entities/api-token.entity';
import { ProviderConfigurationEntity } from '../modules/management/entities/provider-configuration.entity';
import { InfrastructureOperationEntity } from '../modules/infrastructure/servers/entities/infrastructure-operations.entity';
import { InfrastructureOperationLogEntity } from '../modules/infrastructure/operations/entities/infrastructure-operation-log.entity';
import { ServerNameEntity } from '../modules/infrastructure/egress/entities/server-name.entity';
import { ServerEntity } from '../modules/infrastructure/servers/entities/server.entity';
import { ClusterEntity } from '../modules/infrastructure/clusters/entities/cluster.entity';
import { ClusterNodeEntity } from '../modules/infrastructure/clusters/entities/cluster-node.entity';
import { NodeBillableIntervalEntity } from '../modules/infrastructure/clusters/entities/node-billable-interval.entity';
import { VolumeBillableIntervalEntity } from '../modules/infrastructure/clusters/entities/volume-billable-interval.entity';
import { CAKeypairEntity } from '../modules/access/entities/ca-keypair.entity';
import { RepositoryEntity } from '../modules/repositories/entities/repository.entity';
import { RepositoryCredentialEntity } from '../modules/repositories/entities/repository-credential.entity';
import { GitHubIntegrationConfigEntity } from '../modules/repositories/entities/github-integration-config.entity';
import { GitHubAppInstallationEntity } from '../modules/repositories/entities/github-app-installation.entity';
import { GithubUserTokenEntity } from '../modules/repositories/entities/github-user-token.entity';
import { GithubAppManifestStateEntity } from '../modules/repositories/entities/github-app-manifest-state.entity';
import { ClusterFirewallEntity } from '../modules/infrastructure/firewalls/entities/cluster-firewall.entity';
import { WireGuardPeerEntity } from '../modules/infrastructure/networking/entities/wireguard-peer.entity';
import { NetworkLiveSessionEntity } from '../modules/network-speed/entities/network-live-session.entity';
import { NetworkSampleEntity } from '../modules/network-speed/entities/network-sample.entity';
import { NetworkSpeedTestEntity } from '../modules/network-speed/entities/network-speed-test.entity';
import { WireGuardLinkEntity } from '../modules/infrastructure/networking/entities/wireguard-link.entity';
import { FirewallEntity } from '../modules/infrastructure/firewalls/entities/firewall.entity';
import { VNetEntity } from '../modules/infrastructure/vnets/entities/vnet.entity';
import { VNetSubnetEntity } from '../modules/infrastructure/vnets/entities/vnet-subnet.entity';
import { VNetRouteEntity } from '../modules/infrastructure/vnets/entities/vnet-route.entity';
import { DnsZoneEntity } from '../modules/dns/entities/dns-zone.entity';
import { DnsZoneReplicaEntity } from '../modules/dns/entities/dns-zone-replica.entity';
import { ClusterDnsZoneEntity } from '../modules/dns/entities/cluster-dns-zone.entity';
import { AppEndpointEntity } from '../modules/dns/entities/app-endpoint.entity';
import { WildcardCertificateEntity } from '../modules/dns/entities/wildcard-certificate.entity';
import { SanCertificateEntity } from '../modules/dns/entities/san-certificate.entity';
import { ApplicationEntity } from '../modules/applications/entities/application.entity';
import { AppRevisionEntity } from '../modules/applications/entities/app-revision.entity';
import { AppResourceEntity } from '../modules/applications/entities/app-resource.entity';
import { ScheduledJobEntity } from '../modules/applications/entities/scheduled-job.entity';
import { AuditEventEntity } from '../modules/audit/entities/audit-event.entity';
import { AppBuildEntity } from '../modules/app-builds/entities/app-build.entity';
import { BuildCacheSnapshotEntity } from '../modules/app-builds/entities/build-cache-snapshot.entity';
import { UserEntity } from '../modules/auth/entities/user.entity';
import { RefreshTokenEntity } from '../modules/auth/entities/refresh-token.entity';
import { ApiKeyEntity } from '../modules/auth/entities/api-key.entity';
import { FrameworkBuildScoresEntity } from '../modules/frameworks/framework-core/entities/framework-build-scores.entity';
import { ImageEntity } from '../modules/image-registry/entities/image.entity';
import { CrashDiagnosisEntity } from '../modules/scaling/entities/crash-diagnosis.entity';
import { CatalogAppDefinitionEntity } from '../modules/catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../modules/catalog/entities/catalog-install.entity';
import { ObjectStoreShareEntity } from '../modules/database-console/entities/object-store-share.entity';
import { ClusterAuthzInstallEntity } from '../modules/authz/entities/cluster-authz-install.entity';
import { BackupDestinationEntity } from '../modules/backups/entities/backup-destination.entity';
import { BackupKeptDestinationEntity } from '../modules/backups/entities/backup-kept-destination.entity';
import { BackupPolicyEntity } from '../modules/backups/entities/backup-policy.entity';
import { BackupPolicyDestinationEntity } from '../modules/backups/entities/backup-policy-destination.entity';
import { BackupJobEntity } from '../modules/backups/entities/backup-job.entity';
import { BackupArtifactEntity } from '../modules/backups/entities/backup-artifact.entity';
import { BackupArtifactLocationEntity } from '../modules/backups/entities/backup-artifact-location.entity';
import { BackupClusterProtectionEntity } from '../modules/backups/entities/backup-cluster-protection.entity';
import { RestoreJobEntity } from '../modules/backups/entities/restore-job.entity';
import { InferenceConnectionEntity } from '../modules/inference/entities/inference-connection.entity';
import { ModelAccessEntity } from '../modules/model-access/model-access.entity';
import { ModelGatewayEntity } from '../modules/model-access/model-gateway.entity';
import { InferenceUsageEventEntity } from '../modules/inference/entities/inference-usage-event.entity';
import { AssistantMessageLogEntity } from '../modules/assistant/entities/assistant-message-log.entity';
import { McpToolCallLogEntity } from '../modules/mcp/entities/mcp-tool-call-log.entity';
import { IamRoleBindingEntity } from '../modules/iam/entities/iam-role-binding.entity';
import { AccessRequestEntity } from '../modules/iam/entities/access-request.entity';
import { StatusReportDestinationEntity } from '../modules/status-report/status-report-destination.entity';
import { NodeAccessAddressEntity } from '../modules/security/node-access/node-access-address.entity';
import { IamGroupEntity } from '../modules/iam/entities/iam-group.entity';
import { ProjectEntity } from '../modules/projects/entities/project.entity';
import { PreviewBuildEntity } from '../modules/preview-builds/entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../modules/preview-builds/entities/preview-workflow.entity';
import { StackEntity } from '../modules/stacks/entities/stack.entity';
import { StackInstanceEntity } from '../modules/stacks/entities/stack-instance.entity';
import { StackPullRequestEntity } from '../modules/stacks/entities/stack-pull-request.entity';
import { StackInstanceSettingsEntity } from '../modules/stacks/entities/stack-instance-settings.entity';
import { DbReplicationLinkEntity } from '../modules/db-lifecycle/entities/db-replication-link.entity';
import { DbMigrationEntity } from '../modules/db-lifecycle/entities/db-migration.entity';
import { AppMigrationEntity } from '../modules/app-migration/entities/app-migration.entity';
import { FullMigrationEntity } from '../modules/full-migration/entities/full-migration.entity';
import { DemoConfigEntity } from '../modules/demo/entities/demo-config.entity';
import { AlertEventEntity } from '../modules/observability/entities/alert-event.entity';
import { AlertDestinationEntity } from '../modules/observability/entities/alert-destination.entity';
import { MailSuppressionEntity } from '../modules/mail/entities/mail-suppression.entity';
import { MailEventEntity } from '../modules/mail/entities/mail-event.entity';
import { MailConnectionEntity } from '../modules/mail/entities/mail-connection.entity';
import { IdentityEmailProviderEntity } from '../modules/mail/entities/identity-email-provider.entity';
import { IdentityEmailDeliveryEntity } from '../modules/mail/entities/identity-email-delivery.entity';
import { IdentityEmailSendEntity } from '../modules/mail/entities/identity-email-send.entity';
import { AppIdentityEmailProviderEntity } from '../modules/mail/entities/app-identity-email-provider.entity';
import { AppIdentityLinkEntity } from '../modules/app-identity/entities/app-identity-link.entity';
import { ClusterNatsEntity } from '../modules/messaging/entities/cluster-nats.entity';
import { NatsAccountEntity } from '../modules/messaging/entities/nats-account.entity';
import { DbImportEntity } from '../modules/db-import/entities/db-import.entity';
import { IdentityConsoleStateEntity } from '../modules/identity-console/entities/identity-console-state.entity';
import { ActionProposalEntity } from '../modules/action-cycle/entities/action-proposal.entity';
import { AgentConcessionEntity } from '../modules/action-cycle/entities/agent-concession.entity';
import { AgentCommandEntity } from '../modules/action-cycle/entities/agent-command.entity';
import { OperatingContextEntryEntity } from '../modules/operating-context/entities/operating-context-entry.entity';
import { SandboxTenantEntity } from '../modules/sandbox/entities/sandbox-tenant.entity';
import { SandboxWaitlistEntity } from '../modules/sandbox/entities/sandbox-waitlist.entity';
import { SandboxVisitorEntity } from '../modules/sandbox/entities/sandbox-visitor.entity';
import { SandboxVisitorPoolEntity } from '../modules/sandbox/entities/sandbox-visitor-pool.entity';
import { SandboxVisitorAdmissionEntity } from '../modules/sandbox/entities/sandbox-visitor-admission.entity';
import { SandboxVisitorLoginClientEntity } from '../modules/sandbox/entities/sandbox-visitor-login-client.entity';
import { SandboxVisitorUpgradeEntity } from '../modules/sandbox/entities/sandbox-visitor-upgrade.entity';
import { SandboxVisitorRefusalEntity } from '../modules/sandbox/entities/sandbox-visitor-refusal.entity';
import { SandboxTrialEntity } from '../modules/sandbox/entities/sandbox-trial.entity';
import { SandboxTrialExtensionEntity } from '../modules/sandbox/entities/sandbox-trial-extension.entity';
import { SandboxRemovedGuestEntity } from '../modules/sandbox/entities/sandbox-removed-guest.entity';
import { SandboxSettingsEntity } from '../modules/sandbox/entities/sandbox-settings.entity';
import { ScalingGroupEntity } from '../modules/infrastructure/scaling/entities/scaling-group.entity';
import { ScalingDecisionEntity } from '../modules/infrastructure/scaling/entities/scaling-decision.entity';
import { DeferredActionEntity } from '../modules/infrastructure/maintenance/deferred-action.entity';
import { ApplicationServiceEntity } from '../modules/attached-services/entities/application-service.entity';
import { RegistryCredentialEntity } from '../modules/flui-registry/entities/registry-credential.entity';
import { RegistrySigningKeyEntity } from '../modules/flui-registry/entities/registry-signing-key.entity';
import { RegistryStorageEntity } from '../modules/flui-registry/entities/registry-storage.entity';
import { RegistrySettingEntity } from '../modules/flui-registry/entities/registry-setting.entity';

export const entities = [
  SSHKeyEntity,
  ProviderCredentialsEntity,
  ApiTokenEntity,
  ProviderConfigurationEntity,
  InfrastructureOperationEntity,
  ServerEntity,
  ClusterEntity,
  ClusterNodeEntity,
  NodeBillableIntervalEntity,
  VolumeBillableIntervalEntity,
  CAKeypairEntity,
  RepositoryEntity,
  RepositoryCredentialEntity,
  GitHubIntegrationConfigEntity,
  GitHubAppInstallationEntity,
  GithubUserTokenEntity,
  GithubAppManifestStateEntity,
  ClusterFirewallEntity,
  FirewallEntity,
  VNetEntity,
  VNetSubnetEntity,
  VNetRouteEntity,
  DnsZoneEntity,
  DnsZoneReplicaEntity,
  ClusterDnsZoneEntity,
  AppEndpointEntity,
  WildcardCertificateEntity,
  SanCertificateEntity,
  ApplicationEntity,
  AppRevisionEntity,
  AppResourceEntity,
  ScheduledJobEntity,
  AuditEventEntity,
  AppBuildEntity,
  BuildCacheSnapshotEntity,
  UserEntity,
  RefreshTokenEntity,
  ApiKeyEntity,
  FrameworkBuildScoresEntity,
  ImageEntity,
  CrashDiagnosisEntity,
  CatalogAppDefinitionEntity,
  CatalogInstallEntity,
  ObjectStoreShareEntity,
  ClusterAuthzInstallEntity,
  BackupDestinationEntity,
  BackupKeptDestinationEntity,
  BackupPolicyEntity,
  BackupPolicyDestinationEntity,
  BackupJobEntity,
  BackupArtifactEntity,
  BackupArtifactLocationEntity,
  BackupClusterProtectionEntity,
  RestoreJobEntity,
  InferenceConnectionEntity,
  ModelAccessEntity,
  ModelGatewayEntity,
  InferenceUsageEventEntity,
  AssistantMessageLogEntity,
  McpToolCallLogEntity,
  IamRoleBindingEntity,
  AccessRequestEntity,
  StatusReportDestinationEntity,
  NodeAccessAddressEntity,
  IamGroupEntity,
  ProjectEntity,
  PreviewBuildEntity,
  PreviewWorkflowEntity,
  StackEntity,
  StackInstanceEntity,
  StackInstanceSettingsEntity,
  StackPullRequestEntity,
  ServerNameEntity,
  DbReplicationLinkEntity,
  DbMigrationEntity,
  AppMigrationEntity,
  FullMigrationEntity,
  DemoConfigEntity,
  AlertEventEntity,
  AlertDestinationEntity,
  MailSuppressionEntity,
  MailEventEntity,
  MailConnectionEntity,
  IdentityEmailProviderEntity,
  IdentityEmailDeliveryEntity,
  IdentityEmailSendEntity,
  AppIdentityEmailProviderEntity,
  AppIdentityLinkEntity,
  ClusterNatsEntity,
  DbImportEntity,
  NatsAccountEntity,
  IdentityConsoleStateEntity,
  SandboxTenantEntity,
  SandboxWaitlistEntity,
  SandboxVisitorEntity,
  SandboxVisitorPoolEntity,
  SandboxVisitorAdmissionEntity,
  SandboxVisitorLoginClientEntity,
  SandboxVisitorUpgradeEntity,
  SandboxVisitorRefusalEntity,
  SandboxTrialEntity,
  SandboxTrialExtensionEntity,
  SandboxRemovedGuestEntity,
  SandboxSettingsEntity,
  ActionProposalEntity,
  AgentConcessionEntity,
  AgentCommandEntity,
  AssistantConversationEntity,
  InboxItemEntity,
  PushDeviceEntity,
  EmailDailyEntity,
  EmailDigestEntity,
  EmailMuteEntity,
  NotificationChoiceEntity,
  NotificationSettingEntity,
  NotificationTopicEntity,
  ProviderOperationEntity,
  ProviderInstallationEntity,
  OperatorEntity,
  OperatorRunEntity,
  WorkspaceCopyEntity,
  WorkspaceEntity,
  WorkspaceProjectEntity,
  WorkspaceUseEntity,
  WorkspaceJobEntity,
  WorkspaceJobRunEntity,
  WebSessionEntity,
  WebSignInEntity,
  OperatingContextEntryEntity,
  ScalingGroupEntity,
  ScalingDecisionEntity,
  ApplicationServiceEntity,
  InfrastructureOperationLogEntity,
  WireGuardPeerEntity,
  WireGuardLinkEntity,
  NetworkLiveSessionEntity,
  NetworkSampleEntity,
  NetworkSpeedTestEntity,
  DeferredActionEntity,
  RegistryCredentialEntity,
  RegistrySigningKeyEntity,
  RegistryStorageEntity,
  RegistrySettingEntity,
];
