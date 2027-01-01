import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import {
  BackupClient,
  BackupPolicy,
  BackupPolicyActivity,
  HeartbeatStatus,
  PlatformReadiness,
} from '../../../lib/backup-client';
import { printContextBanner } from '../../../lib/context-banner';
import {
  Condition,
  readinessLines,
  readinessVerdict,
  workstationConditions,
} from '../../../lib/platform-readiness';
import { ProfileManager } from '../../../lib/profile-manager';
import type { SealedStorageAccess } from '../../../../../src/modules/backups/utils/storage-access.util';
import { KeptStorageAccess } from '../../../lib/vault/kept-storage-access';
import { SealedPlatformIdentity } from '../../../lib/vault/sealed-platform-identity';
import {
  healthLine,
  runLines,
  scheduleText,
  utcMoment,
} from '../../../lib/backup-activity-format';

export default class BackupPlatformStatus extends Command {
  static readonly description =
    "Show the platform backup policies (operator recipient, dead-man's switch, schedule, next run, health, last run) and whether Flui could be rebuilt from its backup today, with the command that fixes each condition that does not hold.";

  static readonly flags = {
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(BackupPlatformStatus);
    if (!flags.json) printContextBanner();

    const client = BackupClient.fromConfig();
    let storageUnread: string | null = null;
    const [policies, activities, heartbeat, readiness, access] =
      await Promise.all([
        client.listPolicies(),
        client.listPolicyActivity(),
        client.heartbeat().catch(() => null),
        client.platformReadiness().catch(() => null),
        client.platformStorageAccess().catch((error: Error) => {
          storageUnread = error.message;
          return null;
        }),
      ]);
    const platform = policies.filter((p) => p.engineClass === 'platform');
    const activityOf = new Map(activities.map((a) => [a.policyId, a]));
    const conditions = this.conditions(platform, readiness, access);
    const everythingRead = readiness !== null && storageUnread === null;

    if (flags.json) {
      this.log(
        JSON.stringify(
          {
            policies: platform.map((p) => ({
              policy: p,
              activity: activityOf.get(p.id) ?? null,
            })),
            heartbeat,
            readiness: {
              ready: readinessVerdict(conditions, everythingRead),
              fromInstallation: readiness !== null,
              ...(storageUnread ? { storageUnread } : {}),
              conditions,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    this.log('');
    if (platform.length === 0) {
      this.log(chalk.yellow('   No platform backup policies.\n'));
    }
    for (const p of platform) {
      this.printPolicy(p, activityOf.get(p.id) ?? null);
    }
    if (heartbeat) this.printHeartbeat(heartbeat);
    for (const line of readinessLines(conditions, everythingRead)) {
      this.log(line);
    }
    if (storageUnread) {
      this.log(
        chalk.dim(
          `      Whether your vault can open the storage of the backup could not be checked: ${storageUnread}`,
        ),
      );
    }
    if (!readiness) {
      this.log(
        chalk.dim(
          '      What the installation checks could not be read: it needs an administrator, and a Flui recent enough to answer.',
        ),
      );
    }
    this.log('');
  }

  private conditions(
    platform: BackupPolicy[],
    readiness: PlatformReadiness | null,
    access: SealedStorageAccess | null,
  ): Condition[] {
    const policy = platform.find((p) => p.enabled !== false) ?? platform[0];
    const vault = new SealedPlatformIdentity(ProfileManager.getActiveProfile());
    return [
      ...(readiness?.conditions ?? []),
      ...workstationConditions({
        vaultRecipient: vault.recipient(),
        policy: policy
          ? {
              id: policy.id,
              recipient: policy.metadata?.platform?.recipient ?? null,
            }
          : null,
        recovery: vault.recoveryCopy(),
        ...(access
          ? {
              storage: {
                now: access.fingerprint,
                kept: new KeptStorageAccess().read()?.fingerprint ?? null,
              },
            }
          : {}),
      }),
    ];
  }

  private printHeartbeat(h: HeartbeatStatus): void {
    const paint = {
      beating: chalk.green,
      withheld: chalk.red,
      failing: chalk.red,
      off: chalk.dim,
    }[h.state];
    const last = h.lastBeatAt ? chalk.dim(` (last sent ${h.lastBeatAt})`) : '';
    this.log(`   heartbeat now: ${paint(h.state)}${last}`);
    for (const reason of h.reasons) this.log(chalk.yellow(`      ${reason}`));
    this.log('');
  }

  private printPolicy(
    p: BackupPolicy,
    activity: BackupPolicyActivity | null,
  ): void {
    const platform = p.metadata?.platform;
    const recipient = platform?.recipient;
    const heartbeatHost = platform?.heartbeat?.host;

    this.log(
      `   ${chalk.cyan(p.id)}  ${chalk.bold(p.name)}  cluster=${p.clusterId}` +
        (p.enabled === false ? chalk.dim(' [disabled]') : ''),
    );

    const recipientText = recipient
      ? chalk.green(recipient.slice(0, 16) + '…')
      : chalk.red('not configured');
    this.log(`      recipient: ${recipientText}`);

    const heartbeatText = platform?.heartbeat?.set
      ? chalk.green('yes') + ' ' + chalk.dim(`(${heartbeatHost ?? 'set'})`)
      : chalk.yellow('no');
    this.log(`      heartbeat: ${heartbeatText}`);

    if (!activity) {
      this.log(`      health:    ${chalk.dim('unknown')}`);
      this.log('');
      return;
    }
    this.log(`      schedule:  ${scheduleText(activity)}`);
    this.log(`      next run:  ${utcMoment(activity.schedule.nextRunAt)}`);
    this.log(`      health:    ${healthLine(activity)}`);
    this.log(`      last good: ${utcMoment(activity.health.lastSuccessAt)}`);
    this.log('      last run:');
    const shown = activity.lastRun ? [activity.lastRun] : [];
    for (const line of runLines(shown)) {
      this.log(`        ${line.replaceAll('\n', '\n        ')}`);
    }
    this.log('');
  }
}
