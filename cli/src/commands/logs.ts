import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { agentRequestsApi } from '../lib/agent-requests';
import { tableOf } from '../lib/alert-history';
import { logsSince } from '../lib/log-since';
import {
  FollowQuery,
  Following,
  LogEventView,
  LogsView,
  OverviewView,
  lineText,
  logsText,
  scopeOf,
} from '../lib/logs';
import { resolveClusterRef } from '../lib/resolve-cluster';

const EVERY_MS = 3_000;

export default class Logs extends Command {
  static readonly description =
    'What was written, in one list: your applications and, if you manage the infrastructure, servers and Flui itself, with the problems and the changes of the same time. The same page as in the dashboard. Lines are kept for 7 days.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> my-api my-worker --level warning --since 24h',
    '<%= config.bin %> <%= command.id %> main-worker-1 --search "disk"',
    '<%= config.bin %> <%= command.id %> --sources',
    '<%= config.bin %> <%= command.id %> --follow',
  ];

  static readonly enableJsonFlag = true;
  static readonly strict = false;

  static readonly args = {
    sources: Args.string({
      description:
        'Applications or servers to read, by name; "flui" for Flui itself (default: everything)',
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Only what is on this cluster, by name or ID',
    }),
    level: Flags.string({
      char: 'l',
      description: 'At least this serious; warning brings the errors too',
      options: ['warning', 'error'],
    }),
    search: Flags.string({ char: 's', description: 'Lines with this text' }),
    since: Flags.string({
      description:
        'How far back to read: a duration (30m, 2h, 7d) or a date (default: 1h)',
    }),
    lines: Flags.integer({
      char: 'n',
      description: 'How many lines',
      default: 200,
      min: 10,
      max: 1000,
    }),
    'every-line': Flags.boolean({
      description: 'Do not put the same line together, one row each',
    }),
    sources: Flags.boolean({
      description: 'Only who wrote how many errors and warnings, no lines',
      exclusive: ['follow', 'level'],
    }),
    follow: Flags.boolean({
      char: 'f',
      description: 'Keep printing new lines until you stop it with Ctrl-C',
    }),
  };

  async run(): Promise<LogsView | OverviewView> {
    const { argv, flags } = await this.parse(Logs);
    const names = argv as string[];
    const api = agentRequestsApi();
    const read = <T>(path: string, query: Record<string, string | undefined>) =>
      api.get<T>(`${path}?${params(query)}`);

    const range = {
      from: flags.since ? this.since(flags.since) : undefined,
      clusterId: flags.cluster
        ? (await resolveClusterRef(flags.cluster)).id
        : undefined,
    };
    if (flags.sources) {
      const view = await read<OverviewView>('/logs/overview', {
        ...range,
        search: flags.search,
      });
      if (!this.jsonEnabled()) this.log(sourcesText(view));
      return view;
    }
    const scope = names.length
      ? this.scope(
          names,
          await read<OverviewView>('/logs/overview', {
            clusterId: range.clusterId,
          }),
        )
      : {};
    const query = {
      ...range,
      ...scope,
      level: flags.level,
      search: flags.search,
      limit: String(flags.lines),
      together: flags['every-line'] ? 'false' : undefined,
    };
    if (flags.follow) {
      await this.follow((more) =>
        read<LogsView>('/logs', { ...query, together: 'false', ...more }),
      );
    }
    const [view, { events }] = await Promise.all([
      read<LogsView>('/logs', query),
      read<{ events: LogEventView[] }>('/logs/events', { ...range, ...scope }),
    ]);
    const all = { ...view, events };
    if (!this.jsonEnabled()) this.log(logsText(all));
    return all;
  }

  private since(value: string): string {
    try {
      return logsSince(value);
    } catch (error) {
      return this.error((error as Error).message);
    }
  }

  private scope(names: string[], { sources }: OverviewView) {
    try {
      return scopeOf(names, sources);
    } catch (error) {
      return this.error((error as Error).message);
    }
  }

  private async follow(
    read: (query: FollowQuery) => Promise<LogsView>,
  ): Promise<never> {
    process.once('SIGINT', () => process.exit(0));
    const following = new Following();
    let failing = false;
    for (;;) {
      try {
        const { lines, skipped } = await following.next(read);
        if (skipped) {
          process.stderr.write(
            chalk.yellow(
              'Too many lines at once, some are left out. Name fewer sources, or add --level or --search.\n',
            ),
          );
        }
        for (const line of lines) {
          process.stdout.write(
            `${this.jsonEnabled() ? JSON.stringify(line) : lineText(line)}\n`,
          );
        }
        failing = false;
      } catch (error) {
        if (!failing) {
          process.stderr.write(
            chalk.yellow(
              `The lines could not be read (${(error as Error).message}); trying again.\n`,
            ),
          );
        }
        failing = true;
      }
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  }
}

const params = (query: Record<string, string | undefined>) =>
  new URLSearchParams(
    Object.entries(query).filter((e): e is [string, string] => !!e[1]),
  ).toString();

const KIND = { application: 'app', server: 'server', flui: 'Flui' };

function sourcesText({ sources }: OverviewView): string {
  if (!sources.length) return 'Nothing you may read.';
  return tableOf(
    ['Name', 'What', 'Errors', 'Warnings'],
    [...sources]
      .sort((a, b) => b.errors - a.errors || b.warnings - a.warnings)
      .map(({ name, kind, errors, warnings }) => [
        name,
        KIND[kind],
        String(errors),
        String(warnings),
      ]),
  );
}
