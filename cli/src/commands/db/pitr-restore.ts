import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { confirmPrompt } from '../../lib/prompts';

interface RestoreJob {
  id: string;
  status: string;
  targetKind: string;
}

const isFromTemporaryInstance = (error: unknown): boolean =>
  (error as { details?: { code?: string } })?.details?.code ===
  'BACKUP_FROM_TEMPORARY_INSTANCE';

export default class DbPitrRestore extends Command {
  static readonly description =
    'Restore a Flui Postgres database as-of a point in time into a NEW install.\n' +
    'Non-destructive: the source is never touched — a fresh install is created and\n' +
    'recovered from the continuous backup (WAL/PITR). Connect to it with its own\n' +
    'Flui-managed credentials once it is running.\n' +
    'For a database that no longer exists, pass --artifact with one of its backups\n' +
    '(see `flui backup list`).';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> <app-id> --name pg-restored',
    '<%= config.bin %> <%= command.id %> <app-id> --name pg-asof --at "2026-07-03T12:00:00Z"',
    '<%= config.bin %> <%= command.id %> <app-id> --name pg-dr --cluster <cluster-id>',
    '<%= config.bin %> <%= command.id %> --artifact <backup-id> --name pg-back',
  ];

  static readonly args = {
    app: Args.string({
      description:
        'Source database application id (see `flui app list`); omit with --artifact',
      required: false,
    }),
  };

  static readonly flags = {
    name: Flags.string({
      description: 'Display name for the restored install',
      required: true,
    }),
    at: Flags.string({
      description:
        'ISO-8601 instant to recover to (e.g. 2026-07-03T12:00:00Z). Omit for latest.',
    }),
    cluster: Flags.string({
      description: 'Target cluster id (defaults to the source app cluster)',
    }),
    artifact: Flags.string({
      description:
        'Restore from this backup (see `flui backup list`) — works when the database no longer exists',
    }),
    'from-temporary-instance': Flags.boolean({
      description:
        'With --yes, for the last backup of a temporary instance: that you trust the code that ran there, since restoring runs what it wrote in the new database',
      default: false,
    }),
    force: Flags.boolean({
      description:
        'Create it even if the cluster does not have the memory it may use at peak: it can then be slow or be stopped, and so can what runs beside it',
      default: false,
    }),
    yes: Flags.boolean({
      description: 'Skip the confirmation prompt',
      default: false,
    }),
  };

  /** Before asking: "latest" is the last change that was saved, which can be the copy itself. */
  private async sayWhatLatestIs(api: ApiClient, app: string): Promise<void> {
    const status = await api
      .get<{
        latestRestoresTo?: string | null;
        warning?: string | null;
      }>(`/applications/${app}/db-pitr/status`)
      .catch(() => null);
    if (status?.latestRestoresTo) {
      this.log(
        `The latest state that can be restored is the one of ${chalk.cyan(status.latestRestoresTo)}. Anything written later is not in it.`,
      );
    }
    if (status?.warning) this.log(chalk.yellow(status.warning));
  }

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DbPitrRestore);
    const cfg = new ConfigStorage();
    const apiKey = cfg.getApiKeyOrThrow();
    const api = new ApiClient({ baseUrl: cfg.getApiUrlOrThrow(), apiKey });

    if (Boolean(args.app) === Boolean(flags.artifact)) {
      this.error(
        'Name the database to restore, or pass --artifact with one of its backups (not both).',
      );
    }
    const source = args.app ?? `backup ${flags.artifact}`;
    const path = flags.artifact
      ? `/backup-artifacts/${encodeURIComponent(flags.artifact)}/restore-database`
      : `/applications/${args.app}/db-pitr/restore`;

    const asOf = flags.at
      ? `as of ${chalk.cyan(flags.at)}`
      : chalk.cyan('latest');
    if (args.app && !flags.at) await this.sayWhatLatestIs(api, args.app);
    if (!flags.yes) {
      const ok = await confirmPrompt(
        `Restore database ${source} (${asOf}) into a new install "${flags.name}"?`,
        true,
      );
      if (!ok) {
        this.log('Aborted.');
        return;
      }
    }

    const spinner = ora('Creating restore job…').start();
    const start = (trusted: boolean) =>
      api.post<RestoreJob>(path, {
        name: flags.name,
        ...(flags.at ? { recoveryTargetTime: flags.at } : {}),
        ...(flags.cluster ? { clusterId: flags.cluster } : {}),
        ...(flags.force ? { force: true } : {}),
        ...(trusted ? { fromTemporaryInstance: true } : {}),
      });
    let job: RestoreJob;
    try {
      job = await start(flags['from-temporary-instance']).catch(async (e) => {
        if (!isFromTemporaryInstance(e) || flags.yes) throw e;
        spinner.stop();
        this.log(chalk.yellow(`\n${e.message}\n`));
        if (!(await confirmPrompt('Restore it all the same?', false))) {
          return null;
        }
        spinner.start();
        return start(true);
      });
    } catch (e) {
      spinner.fail('Could not start the restore.');
      const how = isFromTemporaryInstance(e)
        ? '\nTo restore it all the same, add --from-temporary-instance.'
        : '';
      this.error(`${e instanceof Error ? e.message : String(e)}${how}`);
    }
    if (!job) {
      this.log('Aborted.');
      return;
    }
    spinner.succeed(
      `Restore job ${chalk.cyan(job.id)} started (${job.status}). ` +
        `The new install boots in recovery mode; track it with \`flui app list\`.`,
    );
  }
}
