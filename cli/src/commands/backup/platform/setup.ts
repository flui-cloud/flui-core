import * as fs from 'node:fs';
import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { BackupClient, BackupPolicy } from '../../../lib/backup-client';
import { listClusters } from '../../../lib/cluster-listing';
import { printContextBanner } from '../../../lib/context-banner';
import { ProfileManager } from '../../../lib/profile-manager';
import { confirmPrompt, promptMaskedInput } from '../../../lib/prompts';
import { KeptStorageAccess } from '../../../lib/vault/kept-storage-access';
import {
  SetupPlan,
  SetupStep,
  planPlatformSetup,
} from '../../../lib/platform-setup';
import {
  SealedPlatformIdentity,
  defaultRecoveryFilePath,
} from '../../../lib/vault/sealed-platform-identity';
import { stdinRequested } from '../../../lib/stdin-value';

export default class BackupPlatformSetup extends Command {
  private passphrase?: string;

  static readonly description =
    'Bring the platform part of a rebuild to the state `flui backup platform status` checks: the key in your vault and its recovery copy, the platform backup on and writing outside the provider of the control cluster, sealed to your key, and a fresh backup. Steps already done are skipped, so it is safe to run again.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --destination offsite --yes',
  ];

  static readonly flags = {
    destination: Flags.string({
      char: 'D',
      description:
        'Destination name or ID for a new platform backup. Defaults to one outside the provider of the control cluster.',
    }),
    'same-provider': Flags.boolean({
      default: false,
      description:
        'Accept a destination at the same provider as the control cluster: an outage of that provider takes Flui and the copy it is rebuilt from together. Without it setup stops and says so.',
    }),
    stdin: Flags.boolean({
      default: false,
      description:
        'Read the vault passphrase from standard input when the key has to be created, for scripts with no terminal.',
    }),
    yes: Flags.boolean({
      char: 'y',
      default: false,
      description: 'Do not ask for confirmation.',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(BackupPlatformSetup);
    printContextBanner();

    const profile = ProfileManager.getActiveProfile();
    const vault = new SealedPlatformIdentity(profile);
    const client = BackupClient.fromConfig();
    const [policies, destinations, readiness, { clusters }, access] =
      await Promise.all([
        client.listPolicies(),
        client.listDestinations(),
        client.platformReadiness().catch(() => null),
        listClusters(),
        client.platformStorageAccess(),
      ]);
    const control = clusters.find(
      (c) => c.clusterType === 'control' || c.clusterType === 'observability',
    );
    if (!control) {
      this.error('No control cluster found for this profile.', { exit: 1 });
    }
    const platform = policies.filter((p) => p.engineClass === 'platform');
    const policy = platform.find((p) => p.enabled !== false) ?? platform[0];
    const backupFresh =
      readiness?.conditions.find((c) => c.id === 'fresh-backup')?.ok ??
      (await this.lastSuccess(client, policy));

    const plan = planPlatformSetup({
      vaultRecipient: vault.recipient(),
      recoveryRecipient: vault.recoveryCopy()?.recipient ?? null,
      controlProvider: control.provider ?? null,
      policy: policy && {
        id: policy.id,
        enabled: policy.enabled !== false,
        recipient: policy.metadata?.platform?.recipient ?? null,
        destinationCount: policy.destinations?.length ?? 0,
        destinationIds: (policy.destinations ?? []).map((d) => d.destinationId),
        sameProviderAccepted: policy.metadata?.sameProviderAck === true,
      },
      destinations,
      backupFresh,
      storage: {
        now: access?.fingerprint ?? null,
        kept: new KeptStorageAccess(profile).read()?.fingerprint ?? null,
        inRecovery: vault.recoveryCopy()?.storage ?? null,
      },
      chosenDestination: flags.destination,
      acceptSameProvider: flags['same-provider'],
    });

    this.preview(plan);
    if (plan.steps.length === 0 && !plan.blocked) {
      await this.config.runCommand('backup:platform:status');
      return;
    }
    if (plan.steps.length > 0) {
      const go = flags.yes || (await confirmPrompt('   Go ahead?', true));
      if (!go) return;
    }

    let current = policy;
    for (const step of plan.steps) {
      current = await this.perform(step, client, control.id, current, profile);
    }
    if (plan.blocked) {
      this.log(chalk.yellow(`\n   ${plan.blocked.says}.`));
      this.log(`   ${chalk.cyan(plan.blocked.fix)}\n`);
      this.exit(1);
    }
    this.log('');
    await this.config.runCommand('backup:platform:status');
  }

  private preview(plan: SetupPlan): void {
    this.log('');
    if (plan.steps.length === 0 && !plan.blocked) {
      this.log(`   ${chalk.green('✔')} Nothing to do.`);
      return;
    }
    plan.steps.forEach((s, i) => this.log(`   ${i + 1}. ${s.says}`));
    if (plan.blocked) {
      this.log(
        chalk.yellow(`   Then it stops: ${plan.blocked.says.toLowerCase()}.`),
      );
    }
    this.log('');
  }

  private async perform(
    step: SetupStep,
    client: BackupClient,
    controlClusterId: string,
    policy: BackupPolicy | undefined,
    profile: string,
  ): Promise<BackupPolicy | undefined> {
    if (step.kind === 'init' || step.kind === 'recovery-copy') {
      await this.writeRecoveryCopy(profile);
      return policy;
    }
    if (step.kind === 'storage-access') {
      const access = await client.platformStorageAccess();
      if (access) new KeptStorageAccess(profile).keep(access);
      const vault = new SealedPlatformIdentity(profile);
      const copyIsCurrent =
        vault.recoveryCopy()?.recipient === vault.recipient();
      if (access || !copyIsCurrent) await this.writeRecoveryCopy(profile);
      return policy;
    }
    const recipient = new SealedPlatformIdentity(profile).recipient();
    const spinner = ora(step.says).start();
    try {
      if (step.kind === 'create') {
        const created = await client.createPolicy({
          name: 'flui-control-plane',
          clusterId: controlClusterId,
          engineClass: 'platform',
          scope: 'cluster_all',
          retentionDays: 30,
          enabled: true,
          destinations: [
            { destinationId: step.destinationId, role: 'primary' },
          ],
          profile: 'single',
          ...(step.sameProvider ? { metadata: { sameProviderAck: true } } : {}),
        });
        await client.setPlatformConfig(created.id, {
          recipient: recipient as string,
        });
        spinner.succeed();
        return created;
      }
      if (step.kind === 'accept-same-provider') {
        await client.updatePolicyOptions(step.policyId, {
          sameProviderAck: true,
        });
      } else if (step.kind === 'resume') {
        await client.resumePolicy(step.policyId);
      } else if (step.kind === 'recipient') {
        await client.setPlatformConfig(step.policyId, {
          recipient: recipient as string,
        });
      } else if (policy) {
        const job = await client.runJobForPolicy(policy.id);
        spinner.succeed(`${step.says}: job ${job.id}`);
        return policy;
      }
      spinner.succeed();
      return policy;
    } catch (error) {
      const err = error as { details?: { message?: string }; message?: string };
      spinner.fail(`${step.says}: ${err.details?.message ?? err.message}`);
      this.exit(1);
    }
  }

  /** The passphrase is asked for once, however many times the copy is written. */
  private async writeRecoveryCopy(profile: string): Promise<void> {
    const last = new SealedPlatformIdentity(profile).recoveryCopy()?.path;
    const out =
      last && fs.existsSync(last) ? last : defaultRecoveryFilePath(profile);
    const args = ['--out', out, ...(fs.existsSync(out) ? ['--force'] : [])];
    if (stdinRequested()) args.push('--stdin');
    else {
      this.passphrase ??= await promptMaskedInput(
        '   Vault passphrase (it also seals the recovery copy)',
      );
      args.push('--passphrase', this.passphrase);
    }
    await this.config.runCommand('backup:platform:init', args);
  }

  private async lastSuccess(
    client: BackupClient,
    policy: BackupPolicy | undefined,
  ): Promise<boolean> {
    if (!policy) return false;
    const activity = await client
      .getPolicyActivity(policy.id)
      .catch(() => null);
    return !!activity?.health.lastSuccessAt;
  }
}
