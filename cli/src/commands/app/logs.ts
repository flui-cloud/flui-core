import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import {
  CliAppService,
  type AppLogEntry,
  type AppLogsOptions,
} from '../../lib/services/cli-app.service';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { envFlag, linkedAppTarget } from '../../lib/repo-link/linked-env';
import { logsSince } from '../../lib/log-since';
import {
  advance,
  emptyCursor,
  pastBoundary,
  type FollowCursor,
} from '../../lib/log-follow';

const FOLLOW_INTERVAL_MS = 2000;

export default class AppLogs extends Command {
  static readonly description =
    'Fetch logs for an application. Without --since it reads the last 24 hours. Each service declared in flui.yaml (a database, a cache) is an application of its own: pass its name to read its logs.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-api',
    '<%= config.bin %> <%= command.id %> my-api --level error',
    '<%= config.bin %> <%= command.id %> my-api --tail 500',
    '<%= config.bin %> <%= command.id %> my-api --search "connection refused"',
    '<%= config.bin %> <%= command.id %> my-api --since 30m',
    '<%= config.bin %> <%= command.id %> my-api --since 2026-12-20T09:00:00Z --stream stderr',
    '<%= config.bin %> <%= command.id %> my-api --follow',
  ];

  static readonly args = {
    name: Args.string({
      description:
        'Application name or slug (default: the application linked to this repository)',
      required: false,
    }),
  };

  static readonly flags = {
    env: envFlag,
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster name or ID (default: auto-detect when only one cluster exists)',
    }),
    level: Flags.string({
      char: 'l',
      description: 'Filter by log level',
      options: ['error', 'warn', 'info', 'debug'],
    }),
    tail: Flags.integer({
      char: 'n',
      description: 'Number of lines to return',
      default: 100,
    }),
    search: Flags.string({
      char: 's',
      description: 'Full-text search query',
    }),
    since: Flags.string({
      description:
        'How far back to read: a duration (30m, 2h, 7d) or a date (default: 24h)',
    }),
    stream: Flags.string({
      description: 'Only standard output or only standard error',
      options: ['stdout', 'stderr'],
    }),
    follow: Flags.boolean({
      char: 'f',
      default: false,
      description:
        'Keep printing new lines as they arrive, oldest first, until you stop it with Ctrl-C',
    }),
    output: Flags.string({
      char: 'o',
      description: 'Output format',
      options: ['text', 'json'],
      default: 'text',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppLogs);
    const target = await linkedAppTarget({
      env: flags.env,
      app: args.name,
      cluster: flags.cluster,
    }).catch((error: Error) => this.error(error.message));
    let start: string | undefined;
    try {
      start = flags.since ? logsSince(flags.since) : undefined;
    } catch (error) {
      this.error((error as Error).message);
    }
    const spinner = ora(`Fetching logs for "${target.app}"...`).start();

    try {
      const { id: clusterId } = await resolveClusterRef(target.cluster);
      const service = await CliAppService.create(clusterId);
      const app = await service.getAppByName(target.app);

      // Per application: the route derives namespace and workload from the
      // application record, which is what the old `--namespace` flag claimed to
      // auto-detect and what the `container`/`app` label juggling above it was
      // working around.
      const query: AppLogsOptions = {
        level: flags.level,
        tail: flags.tail,
        search: flags.search,
        stream: flags.stream,
        start,
      };
      if (flags.follow) {
        spinner.stop();
        await this.follow(service, app.id, query, flags.output === 'json');
        return;
      }
      const result = await service.getLogs(app.id, query);

      spinner.stop();

      if (flags.output === 'json') {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      if (result.logs.length === 0) {
        const levelHint = flags.level ? ` at level "${flags.level}"` : '';
        console.log(
          chalk.yellow(`\n  No logs found for "${target.app}"${levelHint}.\n`),
        );
        return;
      }

      const header = flags.level
        ? chalk.cyan(
            `\n  Logs for ${target.app} (level: ${flags.level}) — ${result.count} lines\n`,
          )
        : chalk.cyan(`\n  Logs for ${target.app} — ${result.count} lines\n`);
      console.log(header);

      for (const entry of result.logs) this.printEntry(entry);

      console.log('');
      console.log(chalk.dim(`  Queried at: ${result.queried_at}`));
      console.log('');
    } catch (error: any) {
      spinner.fail('Failed to fetch logs');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }
  }

  private printEntry(entry: AppLogEntry): void {
    const time = chalk.dim(
      new Date(entry.timestamp).toISOString().replace('T', ' ').slice(0, 23),
    );
    const level = this.colorLevel(entry.level);
    const pod = entry.pod
      ? chalk.dim(`[${entry.pod.split('-').slice(-2).join('-')}]`)
      : '';
    console.log(`  ${time} ${level} ${pod} ${entry.message}`);
  }

  private async follow(
    service: CliAppService,
    appId: string,
    query: AppLogsOptions,
    json: boolean,
  ): Promise<never> {
    process.once('SIGINT', () => process.exit(0));
    let cursor = emptyCursor();
    let failing = false;
    for (;;) {
      try {
        cursor = await this.readNewLines(service, appId, query, cursor, json);
        failing = false;
      } catch (error) {
        if (!failing) {
          console.error(
            chalk.yellow(
              `  Logs could not be read (${(error as Error).message}); trying again.`,
            ),
          );
        }
        failing = true;
      }
      await new Promise((r) => setTimeout(r, FOLLOW_INTERVAL_MS));
    }
  }

  private async readNewLines(
    service: CliAppService,
    appId: string,
    query: AppLogsOptions,
    cursor: FollowCursor,
    json: boolean,
  ): Promise<FollowCursor> {
    const first = cursor.since === null;
    const result = await service.getLogs(appId, {
      ...query,
      start: cursor.since ?? query.start,
      tail: first ? query.tail : 1000,
    });
    const next = advance(cursor, result.logs);
    for (const entry of next.fresh) {
      if (json) console.log(JSON.stringify(entry));
      else this.printEntry(entry);
    }
    const cutShort = first && result.logs.length >= (query.tail ?? 0);
    return cutShort ? pastBoundary(next.cursor) : next.cursor;
  }

  private colorLevel(level?: string): string {
    if (!level) return '     ';
    const padded = level.toUpperCase().padEnd(5);
    switch (level.toLowerCase()) {
      case 'error':
        return chalk.red(padded);
      case 'warn':
        return chalk.yellow(padded);
      case 'info':
        return chalk.blue(padded);
      case 'debug':
        return chalk.dim(padded);
      default:
        return chalk.white(padded);
    }
  }
}
