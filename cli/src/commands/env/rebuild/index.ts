import * as path from 'node:path';
import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { confirmPrompt } from '../../../lib/prompts';
import { ProfileManager } from '../../../lib/profile-manager';
import {
  RebuildJournal,
  RebuildRecord,
  RebuildStepId,
} from '../../../lib/rebuild/rebuild-record';
import {
  REBUILD_STEPS,
  nextStep,
  type RebuildStep,
} from '../../../lib/rebuild/rebuild-steps';
import { RESTORE_KEY_VAR } from '../../../lib/restore-encryption-key';
import { rebuildZones } from '../../../lib/rebuild/rebuild-zones';
import { openProfileKey } from '../../../lib/vault/open-profile-key';
import { flui, runChild, useProfile } from '../../../lib/rebuild/rebuild-child';
import { closeRebuild } from '../../../lib/rebuild/close-rebuild';
import { fluiCommand, profiled } from '../../../lib/flui-command';
import { stopLines } from '../../../lib/rebuild/rebuild-stop';
import {
  GUIDED_REBUILD_VAR,
  ROOM_ONLY_EXIT,
} from '../../../lib/rebuild-refusals';
import type { SealedStorageAccess } from '../../../../../src/modules/backups/utils/storage-access.util';
import { KeptStorageAccess } from '../../../lib/vault/kept-storage-access';
import { downloadKeptBackup } from '../../../lib/rebuild/kept-backup';
import { SealedPlatformIdentity } from '../../../lib/vault/sealed-platform-identity';
import { keepPlatformKey } from '../../../lib/rebuild/keep-platform-key';
import { BackupClient } from '../../../lib/backup-client';
import {
  adoptRebuild,
  installationOf,
  reportDoneSteps,
  reportFailedStep,
} from '../../../lib/rebuild/rebuild-remote';
import {
  PLATFORM_IDENTITIES_VAR,
  openKeyBundle,
  platformKeys,
} from '../../../lib/platform-apply/sealed-backup';

const DOWNLOAD_DIR = 'flui-rebuild-download';
const NEEDS_PLATFORM_KEY: ReadonlySet<RebuildStepId> = new Set([
  'open',
  'create',
  'apply',
]);

export default class EnvRebuild extends Command {
  private lastExit = 0;
  private storage: SealedStorageAccess | null = null;
  private storageFrom = 'your vault';

  static readonly description =
    'Rebuild a lost installation from its platform backup, one step after another: find and open the backup, create the new installation with its key, apply it, sign in, move its domains and bring its applications back. It stops where a person has to act and asks before every step that cannot be undone. Run it again to go on from the first step not done; `flui env rebuild status` shows where it stands.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --bucket flui-backups --endpoint s3.fr-par.scw.cloud --profile rebuilt -- --provider hetzner --node-size cx33',
    '<%= config.bin %> <%= command.id %>',
  ];

  static readonly strict = false;

  static readonly flags = {
    bucket: Flags.string({
      description:
        'Bucket holding the platform backup (first step only). Without it, the one your vault or its recovery copy knows',
    }),
    endpoint: Flags.string({
      description: 'Object storage endpoint of --bucket (first step only)',
    }),
    identity: Flags.string({
      description:
        'Recovery copy of the platform key, to open the backup when the vault that held it is gone',
    }),
    profile: Flags.string({
      description:
        'Profile for the new installation; created when it does not exist (needed to create the installation)',
    }),
    force: Flags.boolean({
      default: false,
      description:
        'Bring the applications back even when the plan says the new cluster has too little room',
    }),
    yes: Flags.boolean({
      char: 'y',
      default: false,
      description:
        'Do not ask before the steps that cannot be undone. Steps that need a person (passphrase, purchase, browser) still do.',
    }),
  };

  async run(): Promise<void> {
    const { flags, argv } = await this.parse(EnvRebuild);
    const createArgs = (argv as string[]).filter((a) => a !== '--');
    const journal = new RebuildJournal();
    const startedFrom = ProfileManager.getActiveProfile();
    let record =
      journal.active() ??
      (await this.takeOver(journal, flags.profile ?? startedFrom)) ??
      journal.start();
    this.log(`\n   ${chalk.bold('Rebuild')} ${record.id}`);
    process.env[GUIDED_REBUILD_VAR] = record.id;

    for (;;) {
      const step = nextStep(record);
      if (!step) {
        this.log(
          `\n   ${chalk.green('✔')} Rebuild ${record.id} is complete.\n`,
        );
        return;
      }
      const index = REBUILD_STEPS.indexOf(step) + 1;
      const counter = chalk.bold(`Step ${index} of ${REBUILD_STEPS.length}`);
      this.log(`\n   ${counter} · ${step.title}`);
      const unnamed = step.id === 'find' && !(flags.bucket && flags.endpoint);
      if (unnamed || NEEDS_PLATFORM_KEY.has(step.id)) {
        await this.unlockPlatformKey(record, flags.identity, startedFrom);
      }
      await this.useProfileOf(record);
      let failure: string | undefined;
      this.lastExit = 0;
      await this.take(step.id, record, flags, createArgs).catch(
        (error: Error & { oclif?: { exit?: number }; code?: string }) => {
          if (error.oclif?.exit === undefined) throw error;
          if (error.code !== 'EEXIT') {
            failure = error.message;
            this.log(chalk.red(`\n   ${error.message}`));
          }
        },
      );
      const after = journal.read(record.id);
      const installation = installationOf(after ?? record);
      if (!after?.steps[step.id]) {
        if (installation) {
          await reportFailedStep(
            installation,
            step.id,
            failure ?? `${step.title}: did not finish`,
          );
        }
        this.printStop(record, step, index, startedFrom);
        this.exit(1);
      }
      if (installation) await reportDoneSteps(installation, after);
      record = after;
    }
  }

  private printStop(
    record: RebuildRecord,
    step: RebuildStep,
    index: number,
    startedFrom: string,
  ): void {
    const profile = record.steps.create?.facts?.profile ?? startedFrom;
    const [first, ...rest] = stopLines({
      index,
      stepId: step.id,
      resume: fluiCommand('env rebuild', profile),
      byHand: profiled(step.command(record), profile),
      roomOnly: this.lastExit === ROOM_ONLY_EXIT,
    });
    this.log(chalk.yellow(`\n   ${first}`));
    for (const line of rest) this.log(`   ${line}`);
    this.log('');
  }

  private async download(bucket?: string, endpoint?: string): Promise<void> {
    const out = path.resolve(DOWNLOAD_DIR);
    if (bucket && endpoint) {
      await flui('backup:platform:download', [
        '--bucket',
        bucket,
        '--endpoint',
        endpoint,
        '--out',
        out,
        '--force',
      ]);
      return;
    }
    const missing = await downloadKeptBackup({
      identities: (process.env[PLATFORM_IDENTITIES_VAR] ?? '').split('\n'),
      storage: this.storage,
      from: this.storageFrom,
      asked: { bucket, endpoint },
      out,
      log: (line) => this.log(chalk.dim(`   ${line}`)),
    });
    if (missing) this.error(missing, { exit: 1 });
  }

  private async signIn(): Promise<void> {
    const open =
      !process.stdin.isTTY ||
      (await confirmPrompt(
        "   Open the browser to sign in as the lost installation's administrator?",
        true,
      ));
    if (open) await flui('auth:login', []);
  }

  /** A rebuild this computer has no record of, picked up from the installation it is making. */
  private async takeOver(
    journal: RebuildJournal,
    profile: string,
  ): Promise<RebuildRecord | null> {
    if (!ProfileManager.listProfiles().includes(profile)) return null;
    try {
      await openProfileKey(profile);
      const view = await BackupClient.fromConfig(profile).platformRebuild();
      if (!view || view.completed) return null;
      const record = adoptRebuild(journal, view, profile);
      this.log(
        `   Picked up from the installation in profile ${chalk.bold(profile)}: the rebuild of ${view.lostClusterId}, at step ${view.next?.number ?? view.steps.length}.`,
      );
      return record;
    } catch {
      return null;
    }
  }

  private async take(
    step: RebuildStepId,
    record: RebuildRecord,
    flags: {
      bucket?: string;
      endpoint?: string;
      identity?: string;
      profile?: string;
      force: boolean;
      yes: boolean;
    },
    createArgs: string[],
  ): Promise<void> {
    const yes = flags.yes ? ['--yes'] : [];
    const force = flags.force ? ['--force'] : [];
    const facts = (id: RebuildStepId) => record.steps[id]?.facts ?? {};
    switch (step) {
      case 'find':
        await this.download(flags.bucket, flags.endpoint);
        return;
      case 'open':
        await flui('backup:platform:restore', [
          '--bundle',
          facts('find').bundle,
          '--dump',
          facts('find').dump,
          '--check',
        ]);
        return;
      case 'create':
        await this.createInstallation(
          record,
          flags.profile,
          createArgs,
          flags.identity,
        );
        return;
      case 'apply':
        await flui('backup:platform:apply', [
          '--bundle',
          facts('open').bundle,
          '--dump',
          facts('open').dump,
          ...yes,
        ]);
        return;
      case 'login':
        await this.signIn();
        return;
      case 'ssh-ca':
        await flui('env:hand-over-ssh-ca', []);
        return;
      case 'zones':
        await rebuildZones({
          lostClusterId: facts('open').installation,
          journal: new RebuildJournal(),
          confirm: flags.yes
            ? async () => true
            : (q) => confirmPrompt(q, false),
          log: (line) => this.log(line),
        });
        return;
      case 'plan':
        this.lastExit = await flui('cluster:rebuild-control', [
          '--plan',
          ...force,
        ]);
        return;
      case 'rebuild':
        this.lastExit = await flui('cluster:rebuild-control', [
          ...yes,
          ...force,
        ]);
        return;
      case 'verify':
        await flui(
          'app:list',
          facts('plan').to ? ['--cluster', facts('plan').to] : [],
        );
        new RebuildJournal().note('verify');
        return;
      case 'close':
        await closeRebuild(record, flags.yes, (line) => this.log(line));
        return;
    }
  }

  /**
   * The platform keys are unlocked once, from the vault of the profile that
   * opened the backup or from the recovery copy, and reach the steps only
   * through their environment.
   */
  private async unlockPlatformKey(
    record: RebuildRecord,
    identityFile: string | undefined,
    startedFrom: string,
  ): Promise<void> {
    if (process.env[PLATFORM_IDENTITIES_VAR]) return;
    const profile = record.steps.open?.facts?.keyProfile ?? startedFrom;
    if (!identityFile) await openProfileKey(profile);
    try {
      const { identities, storage } = await platformKeys({
        identityFile,
        profile,
      });
      this.storage = storage;
      this.storageFrom = identityFile
        ? `the recovery copy ${identityFile}`
        : `the vault of profile ${profile}`;
      process.env[PLATFORM_IDENTITIES_VAR] = identities.join('\n');
    } catch (err) {
      this.error((err as Error).message, { exit: 1 });
    }
  }

  /** The key read from the backup lives only in the child's environment and is never printed. */
  private async createInstallation(
    record: RebuildRecord,
    profile: string | undefined,
    createArgs: string[],
    identityFile: string | undefined,
  ): Promise<void> {
    if (!profile) {
      this.error(
        'Creating the new installation needs a profile of its own: pass --profile <name>.',
        { exit: 1 },
      );
    }
    const { bundle, keyProfile } = record.steps.open?.facts ?? {};
    if (!bundle) {
      this.error('The backup was not opened yet: run the open step first.', {
        exit: 1,
      });
    }
    let key: string;
    try {
      key = (
        await openKeyBundle(
          (process.env[PLATFORM_IDENTITIES_VAR] ?? '').split('\n'),
          bundle,
        )
      ).encryptionKey;
    } catch (err) {
      this.error((err as Error).message, { exit: 1 });
    }
    if (!ProfileManager.listProfiles().includes(profile)) {
      await flui('context:create', [profile]);
    }
    await useProfile(profile);
    const created = await runChild(['env', 'create', ...createArgs], {
      ...process.env,
      FLUI_PROFILE: profile,
      [RESTORE_KEY_VAR]: key,
    });
    if (created !== 0) return;
    await openProfileKey(profile);
    const kept = await keepPlatformKey(
      new SealedPlatformIdentity(profile),
      (process.env[PLATFORM_IDENTITIES_VAR] ?? '').split('\n'),
      identityFile
        ? {
            path: path.resolve(identityFile),
            storage: this.storage?.fingerprint,
          }
        : new SealedPlatformIdentity(keyProfile).recoveryCopy(),
    );
    if (this.storage) new KeptStorageAccess(profile).keep(this.storage);
    if (kept === 'kept') {
      this.log(
        chalk.dim(
          `   The platform backup key is now in the vault of profile ${profile}.`,
        ),
      );
    }
  }

  private async useProfileOf(record: RebuildRecord): Promise<void> {
    const profile = record.steps.create?.facts?.profile;
    if (profile) await useProfile(profile);
  }
}
