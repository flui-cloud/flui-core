import { QueryRunner } from 'typeorm';
import { PhysicalDbMigration1790000000028 } from './1790000000028-PhysicalDbMigration';
import { migrations } from './index';

describe('PhysicalDbMigration1790000000028', () => {
  const run = async () => {
    const statements: string[] = [];
    const runner = {
      query: jest.fn(async (sql: string) => {
        statements.push(sql);
        return [];
      }),
    } as unknown as QueryRunner;
    await new PhysicalDbMigration1790000000028().up(runner);
    return statements.join('\n');
  };

  it('allows one live link per owner and indexes open links by node', async () => {
    const sql = await run();
    expect(sql).toContain(
      `ON "wg_links" ("ownerId") WHERE "state" <> 'closed'`,
    );
    expect(sql).toContain(
      `ON "wg_links" ("listenerNodeId") WHERE "state" = 'open'`,
    );
    expect(sql).toContain(
      `ON "wg_links" ("dialerNodeId") WHERE "state" = 'open'`,
    );
  });

  it('keeps existing replication links and migrations logical', async () => {
    const sql = await run();
    expect(sql).toContain(
      `"db_replication_links" ADD COLUMN IF NOT EXISTS "kind" character varying(16) NOT NULL DEFAULT 'logical'`,
    );
    expect(sql).toContain(
      `"db_migrations" ADD COLUMN IF NOT EXISTS "kind" character varying(16) NOT NULL DEFAULT 'logical'`,
    );
    expect(sql).toContain(
      `"db_migrations" ADD COLUMN IF NOT EXISTS "fence" jsonb`,
    );
  });

  it('is registered last among the migration-feature migrations', () => {
    const at = migrations.indexOf(PhysicalDbMigration1790000000028);
    expect(at).toBeGreaterThan(0);
    expect(migrations.slice(at + 1).map((m) => m.name)).toEqual([
      'MigrationMeasures1790000000029',
      'BridgeBeforeFence1790000000030',
      'DbPooler1790000000031',
      'DbPoolerCut1790000000032',
      'RegistrySettings1790000000033',
      'SandboxVisitors1790000000034',
      'SandboxVisitorEntrance1790000000035',
      'SandboxVisitorUpgrades1790000000036',
      'SandboxVisitorRecords1790000000037',
      'SandboxVisitorTryClients1790000000038',
      'IdentityEmail1790000000039',
      'IdentityConsoleState1790000000040',
      'ControlPeerPerNode1790000000041',
      'AppHistoryIndexes1790000000042',
      'InferenceUsageIpHash1790000000043',
      'InferenceUsageCachedTokens1790000000044',
      'DatabaseHa1790000000045',
      'ReplicatedVolumes1790000000046',
      'IdentityEmailSends1790000000047',
      'AppIdentityLinks1790000000048',
      'CatalogInstallIdentity1790000000049',
      'ClusterNats1790000000050',
      'AppPorts1790000000051',
      'DbImports1790000000052',
      'AppIdentityEmail1790000000053',
      'SshCaRotation1790000000054',
      'AccessRequests1790000000055',
      'NodeRebootRound1790000000056',
      'StatusReportDestination1790000000057',
      'CertificateStackUpgrade1790000000058',
      'NodeAccessAddresses1790000000059',
      'SandboxTrials1790000000060',
      'SandboxSettings1790000000061',
      'GuestsLeaveShowcase1790000000062',
      'SandboxTrialInviteCodes1790000000063',
      'DnsZoneProviderZoneName1790000000064',
      'BackupSameProviderAck1790000000065',
      'InstallationRebuildOperation1790000000066',
      'SandboxTrialRequests1790000000067',
      'SandboxTrialLifecycle1790000000068',
      'ScalingMemoryTrigger1790000000069',
      'SandboxSleep1790000000070',
      'AppBuildRunFacts1790000000071',
      'Stacks1790000000073',
      'ClusterAgentToken1790000000075',
      'RevisionArtifacts1790000000076',
      'StackInstances1790000000077',
      'StackInstanceLimits1790000000078',
      'ServerNames1790000000079',
      'ApiKeyTemporaryInstances1790000000080',
      'StackInstanceSnapshot1790000000081',
      'PreviewBuilds1790000000082',
      'StackInstanceWork1790000000083',
      'CloneStackOperation1790000000084',
      'StackInstanceAddresses1790000000085',
      'StackInstanceData1790000000086',
      'StackPreviews1790000000087',
      'StackInstanceSleep1790000000088',
      'StackPreviewComments1790000000089',
      'StackInstanceRealData1790000000090',
      'ForkPreviews1790000000091',
      'RestoredInstalls1790000000093',
      'CloneRealData1790000000094',
      'PreviewClosedAt1790000000095',
      'InstanceSettings1790000000096',
      'AgentCommands1790000000100',
      'WebSessions1790000000101',
      'AssistantConversations1790000000102',
      'Inbox1790000000103',
      'PushDevices1790000000104',
      'Operators1790000000105',
      'Workspaces1790000000106',
      'NotificationChoices1790000000107',
      'DiagnosisClosedByPerson1790000000108',
      'EmailMutes1790000000109',
      'PreviewDataVouched1790000000110',
      'NotificationTopics1790000000190',
      'PreviewFilesLeaving1790000000191',
      'ProviderOperations1790000000200',
      'ProviderNames1790000000210',
      'NetworkSpeed1790000000300',
      'NetworkSpeedTests1790000000310',
      'NameServers1790000000320',
      'KeptDestinations1790000000330',
      'StorageKinds1790000000340',
      'StorageKeySettings1790000000350',
      'DnsProviders1790000000360',
      'ModelAccess1790000000500',
      'InstallResume1790000000501',
    ]);
    expect(migrations[at - 1].name).toMatch(/179000000002[67]$/);
  });
});
