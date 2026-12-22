import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { confirmPrompt } from '../../../lib/prompts';
import { ProfileManager } from '../../../lib/profile-manager';
import {
  RebuildJournal,
  RebuildRecord,
  RebuildStepId,
} from '../../../lib/rebuild/rebuild-record';
import { REBUILD_STEPS, nextStep } from '../../../lib/rebuild/rebuild-steps';
import { RESTORE_KEY_VAR } from '../../../lib/restore-encryption-key';
import { rebuildZones } from '../../../lib/rebuild/rebuild-zones';
import { openProfileKey } from '../../../lib/vault/open-profile-key';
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
  platformIdentities,
} from '../../../lib/platform-apply/sealed-backup';

const DOWNLOAD_DIR = 'flui-rebuild-download';
const NEEDS_PLATFORM_KEY: ReadonlySet<RebuildStepId> = new Set([
  'open',
  'create',
  'apply',
]);

export default class EnvRebuild extends Command {
  static readonly description =
    'Rebuild a lost installation from its platform backup, one step after another: find and open the backup, create the new installation with its key, apply it, sign in, move its domains and bring its applications back. It stops where a person has to act and asks before every step that cannot be undone. Run it again to go on from the first step not done; `flui env rebuild status` shows where it stands.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --bucket flui-backups --endpoint s3.fr-par.scw.cloud --profile rebuilt -- --provider hetzner --node-size cx33',
    '<%= config.bin %> <%= command.id %>',
  ];

  static readonly strict = false;

  static readonly flags = {
    bucket: Flags.string({
      description: 'Bucket holding the platform backup (first step only)',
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
      if (NEEDS_PLATFORM_KEY.has(step.id)) {
        await this.unlockPlatformKey(record, flags.identity, startedFrom);
      }
      await this.useProfileOf(record);
      let failure: string | undefined;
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
        this.log(
          chalk.yellow(
            `\n   Step ${index} did not finish. When it is fixed, run ${chalk.cyan('flui env rebuild')} again.`,
          ),
        );
        if ((step.id === 'plan' || step.id === 'rebuild') && !flags.force) {
          this.log(
            `   If the plan refused for room only: ${chalk.cyan('flui env rebuild --force')}`,
          );
        }
        this.log(`   By hand: ${chalk.cyan(step.command(record))}\n`);
        this.exit(1);
      }
      if (installation) await reportDoneSteps(installation, after);
      record = after;
    }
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
    const facts = (id: RebuildStepId) => record.steps[id]?.facts ?? {};
    switch (step) {
      case 'find': {
        if (!flags.bucket || !flags.endpoint) {
          this.error(
            'The first step needs the bucket the platform backup is in: pass --bucket and --endpoint.',
            { exit: 1 },
          );
        }
        await flui('backup:platform:download', [
          '--bucket',
          flags.bucket,
          '--endpoint',
          flags.endpoint,
          '--out',
          path.resolve(DOWNLOAD_DIR),
          '--force',
        ]);
        return;
      }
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
        await flui('auth:login', []);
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
        await flui('cluster:rebuild-control', [
          '--plan',
          ...(flags.force ? ['--force'] : []),
        ]);
        return;
      case 'rebuild':
        await flui('cluster:rebuild-control', [
          ...yes,
          ...(flags.force ? ['--force'] : []),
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
        await this.closeRebuild(record, flags.yes);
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
      const identities = await platformIdentities({ identityFile, profile });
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
    const bundle = record.steps.open?.facts?.bundle;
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
      identityFile ? path.resolve(identityFile) : undefined,
    );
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

  private async closeRebuild(
    record: RebuildRecord,
    yes: boolean,
  ): Promise<void> {
    const downloaded = [
      record.steps.find?.facts?.bundle,
      record.steps.find?.facts?.dump,
    ].filter((f): f is string => !!f && fs.existsSync(f));
    if (downloaded.length) {
      const remove =
        yes ||
        (await confirmPrompt(
          `   Delete the downloaded backup (${downloaded.map((f) => path.basename(f)).join(', ')})? It stays in its bucket.`,
          true,
        ));
      if (remove) {
        for (const f of downloaded) fs.rmSync(f, { force: true });
        removeIfEmpty(path.dirname(downloaded[0]));
      }
    }
    this.log(
      chalk.dim(
        '   What is left of the lost installation (its servers, if any survived) is removed with `flui env destroy` from its own profile.',
      ),
    );
    new RebuildJournal().close();
  }
}

function removeIfEmpty(dir: string): void {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    /* a folder left behind holds nothing of the backup */
  }
}

async function useProfile(profile: string): Promise<void> {
  if (process.env.FLUI_PROFILE === profile) return;
  process.env.FLUI_PROFILE = profile;
  await openProfileKey(profile);
}

/** Every step runs as a child: a command that reaches the platform ends its own process when it is done. */
function flui(id: string, args: string[]): Promise<number> {
  return runChild([...id.split(':'), ...args], process.env);
}

function runChild(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.argv[1], ...args], {
      stdio: 'inherit',
      env,
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
