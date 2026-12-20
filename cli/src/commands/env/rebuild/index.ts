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

const OPEN_DIR = 'flui-rebuild';
const DOWNLOAD_DIR = 'flui-rebuild-download';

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
    let record = journal.active() ?? journal.start();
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
      await this.useProfileOf(record);
      await this.take(step.id, record, flags, createArgs).catch(
        (error: Error & { oclif?: { exit?: number }; code?: string }) => {
          if (error.oclif?.exit === undefined) throw error;
          if (error.code !== 'EEXIT')
            this.log(chalk.red(`\n   ${error.message}`));
        },
      );
      const after = journal.read(record.id);
      if (!after?.steps[step.id]) {
        this.log(
          chalk.yellow(
            `\n   Step ${index} did not finish. When it is fixed, run ${chalk.cyan('flui env rebuild')} again.`,
          ),
        );
        this.log(`   By hand: ${chalk.cyan(step.command(record))}\n`);
        this.exit(1);
      }
      record = after;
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
          '--out',
          path.resolve(OPEN_DIR),
          '--force',
          ...(flags.identity ? ['--identity', flags.identity] : []),
        ]);
        return;
      case 'create':
        await this.createInstallation(record, flags.profile, createArgs);
        return;
      case 'apply':
        await flui('backup:platform:apply', [
          '--from',
          facts('open').dir,
          ...yes,
        ]);
        return;
      case 'login':
        await flui('auth:login', []);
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
        await flui('cluster:rebuild-control', ['--plan']);
        return;
      case 'rebuild':
        await flui('cluster:rebuild-control', [
          ...yes,
          ...(flags.force ? ['--force'] : []),
        ]);
        return;
      case 'verify':
        await flui('app:list', ['--cluster', facts('open').installation]);
        new RebuildJournal().note('verify');
        return;
      case 'close':
        await this.closeRebuild(record, flags.yes);
        return;
    }
  }

  /** The key read from the opened backup lives only in the child's environment and is never printed. */
  private async createInstallation(
    record: RebuildRecord,
    profile: string | undefined,
    createArgs: string[],
  ): Promise<void> {
    if (!profile) {
      this.error(
        'Creating the new installation needs a profile of its own: pass --profile <name>.',
        { exit: 1 },
      );
    }
    if (!ProfileManager.listProfiles().includes(profile)) {
      await flui('context:create', [profile]);
    }
    await useProfile(profile);
    const keysFile = path.join(
      record.steps.open?.facts?.dir ?? OPEN_DIR,
      'install-keys.env',
    );
    const line = fs
      .readFileSync(keysFile, 'utf-8')
      .split('\n')
      .find((l) => l.startsWith(`${RESTORE_KEY_VAR}=`));
    if (!line) {
      this.error(
        `${keysFile} carries no ${RESTORE_KEY_VAR}; open the backup again.`,
        {
          exit: 1,
        },
      );
    }
    const key = line.slice(RESTORE_KEY_VAR.length + 1).trim();
    await runChild(['env', 'create', ...createArgs], {
      ...process.env,
      FLUI_PROFILE: profile,
      [RESTORE_KEY_VAR]: key,
    });
  }

  private async useProfileOf(record: RebuildRecord): Promise<void> {
    const profile = record.steps.create?.facts?.profile;
    if (profile) await useProfile(profile);
  }

  private async closeRebuild(
    record: RebuildRecord,
    yes: boolean,
  ): Promise<void> {
    const dir = record.steps.open?.facts?.dir;
    if (dir && fs.existsSync(dir)) {
      const remove =
        yes ||
        (await confirmPrompt(
          `   ${dir} holds the opened backup in plain text. Delete it now?`,
          true,
        ));
      if (remove) fs.rmSync(dir, { recursive: true, force: true });
    }
    this.log(
      chalk.dim(
        '   What is left of the lost installation (its servers, if any survived) is removed with `flui env destroy` from its own profile.',
      ),
    );
    new RebuildJournal().close();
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
