import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  RebuildJournal,
  noteRebuildStep,
} from '../../../lib/rebuild/rebuild-record';
import { Command, Errors, Flags } from '@oclif/core';
import { describeError } from 'src/modules/shared/utils/error.util';
import chalk from 'chalk';
import ora, { Ora } from 'ora';
import { getNestApp, closeNestApp } from '../../../lib/nest-app';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmPrompt } from '../../../lib/prompts';
import { resolveClusterSshTarget } from '../../../lib/cluster-ssh-target';
import { CliControlClusterService } from '../../../services/cli-control-cluster.service';
import { CliSshService } from '../../../services/cli-ssh.service';
import { CliClusterRepository } from '../../../lib/repositories/cli-cluster.repository';
import { EncryptionService } from 'src/modules/shared/encryption/services/encryption.service';
import { KubernetesService } from 'src/modules/infrastructure/shared/services/kubernetes.service';
import {
  ClusterEntity,
  ClusterStatus,
} from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import {
  OpenedBackup,
  readOpenedBackup,
} from '../../../lib/platform-apply/opened-backup';
import {
  openKeyBundle,
  openedFromBundle,
  platformIdentities,
} from '../../../lib/platform-apply/sealed-backup';
import { ProfileManager } from '../../../lib/profile-manager';
import { fluiCommand } from '../../../lib/flui-command';
import {
  ApplyResult,
  ApplyStopped,
} from '../../../lib/platform-apply/control-plane';
import {
  Preflight,
  preflight,
} from '../../../lib/platform-apply/apply-preflight';
import { applyBackup } from '../../../lib/platform-apply/apply-runner';
import {
  KubeApiTunnel,
  KubeControlPlane,
  openKubeApiTunnel,
} from '../../../lib/platform-apply/kube-control-plane';

export default class BackupPlatformApply extends Command {
  static readonly description =
    'Make a fresh installation become the one a platform backup came from: ' +
    'load its control-plane database, put back the keys that live only in the ' +
    'cluster, retire the lost control cluster and start Flui again. Run it with ' +
    'the profile of the fresh installation, on the downloaded backup — opened in ' +
    'memory, never written out in plaintext — or on a folder `flui backup platform restore` wrote.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --bundle ./keybundle.age --dump ./flui-pg.dump.gz.enc',
    '<%= config.bin %> <%= command.id %> --bundle ./keybundle.age --dump ./flui-pg.dump.gz.enc --identity ./flui-staging-platform-recovery.age',
    '<%= config.bin %> <%= command.id %> --from ./flui-rebuild --yes',
  ];

  static readonly flags = {
    bundle: Flags.string({
      description: 'Path to the age-sealed key bundle (keybundle.age)',
      dependsOn: ['dump'],
      exclusive: ['from'],
    }),
    dump: Flags.string({
      description:
        'Path to the encrypted control-plane dump (flui-pg.dump.gz.enc)',
      dependsOn: ['bundle'],
    }),
    identity: Flags.string({
      description:
        'Recovery copy written by `flui backup platform init`, with --bundle. Omit it to use the keys in your vault.',
      dependsOn: ['bundle'],
    }),
    passphrase: Flags.string({
      description:
        'Passphrase of the recovery copy — your vault passphrase (prompted if omitted)',
      dependsOn: ['identity'],
    }),
    from: Flags.string({
      description:
        'Folder written by `flui backup platform restore`, instead of --bundle and --dump',
    }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Skip the confirmation',
    }),
    force: Flags.boolean({
      description:
        'Load even when the installation already has records of its own, or the backup was applied before',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(BackupPlatformApply);
    printContextBanner();

    let backup: OpenedBackup;
    try {
      backup = flags.bundle
        ? openedFromBundle(
            await openKeyBundle(
              await platformIdentities({
                identityFile: flags.identity,
                passphrase: flags.passphrase,
                profile: ProfileManager.getActiveProfile(),
              }),
              flags.bundle,
            ),
            { bundle: flags.bundle, dump: flags.dump as string },
          )
        : readOpenedBackup(flags.from ?? './flui-rebuild');
    } catch (err) {
      this.error((err as Error).message);
    }

    const app = await getNestApp();
    let tunnel: KubeApiTunnel | undefined;
    let spinner: Ora | undefined;
    try {
      const cluster = await this.freshInstallation(
        app.get(CliControlClusterService),
      );
      const master = cluster.nodes?.find((n) => n.nodeType === 'master');
      if (!master?.serverName || !cluster.kubeconfigEncrypted) {
        this.error(
          'The control cluster in this profile has no master or kubeconfig recorded.',
        );
      }

      spinner = ora('Reaching the control cluster').start();
      tunnel = await openKubeApiTunnel(
        app.get(CliSshService),
        resolveClusterSshTarget(cluster, cluster.masterIpAddress as string),
        app.get(EncryptionService).decrypt(cluster.kubeconfigEncrypted),
      );
      const cp = new KubeControlPlane(
        app.get(KubernetesService),
        tunnel.kubeconfig,
        master.serverName,
      );
      const checked = await preflight(cp, backup, cluster.id);
      spinner.succeed('Reached the control cluster');
      spinner = undefined;

      this.describe(backup, cluster, checked);
      if (checked.refusal) this.error(checked.refusal);
      if (checked.needsForce && !flags.force) this.error(checked.needsForce);
      if (
        !flags.yes &&
        !(await confirmPrompt(
          '   Apply the backup to this installation?',
          false,
        ))
      ) {
        this.log('   Nothing was changed.');
        return;
      }

      let current: Ora | undefined;
      const result = await applyBackup(
        cp,
        backup,
        {
          ownClusterId: cluster.id,
          ownProvider: cluster.provider,
          authMode: checked.authMode,
          rebuildId: new RebuildJournal().active()?.id ?? randomUUID(),
        },
        {
          step: (label) => {
            current = ora(label).start();
            spinner = current;
          },
          done: (label) => {
            current?.succeed(label);
            spinner = undefined;
          },
        },
      );
      if (backup.zitadelMasterkey) {
        await this.rememberMasterkey(
          app.get(CliClusterRepository),
          app.get(EncryptionService),
          cluster,
          backup.zitadelMasterkey,
        );
      }
      noteRebuildStep('apply', {
        installation: backup.masterEnvId,
        ...(result.rebuildOperationId
          ? { operation: result.rebuildOperationId }
          : {}),
      });
      this.report(backup, result);
    } catch (err) {
      spinner?.fail();
      if (err instanceof ApplyStopped) {
        this.log('');
        this.log(chalk.red(`   ${err.message}`));
        err.details
          .slice(0, 20)
          .forEach((d) => this.log(chalk.dim(`     ${d}`)));
        this.log('');
        this.exit(1);
      }
      if (err instanceof Errors.CLIError || err instanceof Errors.ExitError) {
        throw err;
      }
      this.log('');
      this.log(chalk.red(`   ${describeError(err)}`));
      this.log(
        chalk.dim(
          `   Read \`${fluiCommand('env status')}\` before running the command again: it says whether the API is still up.`,
        ),
      );
      this.log('');
      this.exit(1);
    } finally {
      tunnel?.close();
      await closeNestApp();
    }
  }

  private async freshInstallation(
    control: CliControlClusterService,
  ): Promise<ClusterEntity> {
    const cluster = await control.getControlCluster();
    if (!cluster) {
      this.error(
        `This profile has no installation. Create the fresh one first with the encryption key of the backup: FLUI_RESTORE_ENCRYPTION_KEY=$(${fluiCommand('backup platform restore')} --bundle <keybundle.age> --print-key) ${fluiCommand('env create')}`,
      );
    }
    if (cluster.status !== ClusterStatus.READY || !cluster.masterIpAddress) {
      this.error(`The installation is not ready (status: ${cluster.status}).`);
    }
    return cluster;
  }

  /** `env reinstall` renders the identity provider's masterkey from the profile. */
  private async rememberMasterkey(
    repo: CliClusterRepository,
    encryption: EncryptionService,
    cluster: ClusterEntity,
    masterkey: string,
  ): Promise<void> {
    cluster.metadata = {
      ...cluster.metadata,
      zitadelMasterkeyEncrypted: encryption.encrypt(masterkey),
    };
    await repo.save(cluster);
  }

  private describe(
    backup: OpenedBackup,
    cluster: ClusterEntity,
    checked: Preflight,
  ): void {
    const taken = backup.createdAt
      ? chalk.dim(', taken ' + backup.createdAt)
      : '';
    this.log('');
    this.log(`   ${chalk.bold('Backup of')}   ${backup.masterEnvId}${taken}`);
    this.log(
      `   ${chalk.bold('Applied to')}  ${cluster.name} ${chalk.dim('(' + cluster.id + ')')}`,
    );
    this.log(`   ${chalk.bold('Databases')}   ${backup.databases.join(', ')}`);
    this.log(
      `   ${chalk.bold('Sign-in')}     ${checked.authMode === 'oidc' ? 'identity provider' : 'local accounts'}`,
    );
    this.log('');
    this.log(
      '   The API and the identity provider stop for a few minutes. Every record of',
    );
    this.log(
      "   this installation is replaced by the backup's, and its sign-in becomes the",
    );
    this.log(
      "   previous installation's: you sign in again as that administrator.",
    );
    for (const w of checked.warnings) this.log(chalk.yellow(`   ⚠  ${w}`));
    if (checked.needsForce)
      this.log(chalk.yellow(`   ⚠  ${checked.needsForce}`));
    this.log('');
  }

  private report(backup: OpenedBackup, result: ApplyResult): void {
    this.log('');
    for (const w of result.warnings) this.log(chalk.yellow(`   ⚠  ${w}`));
    if (!result.ownRowPresent) {
      this.log(
        chalk.yellow(
          `   ⚠  The API has not recorded this installation's own control cluster yet; \`${fluiCommand('cluster list')}\` should show it within a minute.`,
        ),
      );
    }
    this.log('');
    this.log(
      `   ${chalk.green('✔')} This installation now holds the records of ${chalk.bold(backup.masterEnvId)}, retired as a lost control cluster.`,
    );
    this.log('');
    this.log(`   ${chalk.bold('Next')}:`);
    const steps = [
      `${chalk.cyan(fluiCommand('auth login'))}, as the previous installation's administrator`,
      `${chalk.cyan(fluiCommand('app list --cluster ' + backup.masterEnvId))}, to check that the applications of the lost control cluster are on record`,
      `${chalk.cyan(fluiCommand('cluster rebuild-control --plan'))}, then without ${chalk.cyan('--plan')}, to bring back the applications that ran on the lost control cluster`,
    ];
    if (backup.plaintextDir) {
      steps.push(
        `delete ${chalk.cyan(path.basename(backup.plaintextDir))}: it holds plaintext key material`,
      );
    }
    steps.forEach((s, i) => this.log(`     ${i + 1}. ${s}`));
    this.log('');
  }
}
