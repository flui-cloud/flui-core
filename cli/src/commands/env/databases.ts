import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { confirm } from '@inquirer/prompts';
import type { PlatformDatabasesView } from 'src/modules/platform-databases/platform-databases.core';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { printContextBanner } from '../../lib/context-banner';
import { followMove } from '../../lib/platform-databases-move';

const PATH = '/platform/databases';

export default class EnvDatabases extends Command {
  static readonly description =
    "Where Flui's own databases are: the disk of its server, or the shared volume, which is slower. " +
    '--move takes them to the disk of the server. Flui is off for a minute or two and applications keep running; ' +
    'if anything goes wrong everything goes back by itself.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --move',
    '<%= config.bin %> <%= command.id %> --remove-earlier-copies',
  ];

  static readonly flags = {
    move: Flags.boolean({
      default: false,
      description: 'Move them to the disk of the server',
      exclusive: ['remove-earlier-copies'],
    }),
    'remove-earlier-copies': Flags.boolean({
      default: false,
      description: 'Delete the files a move left on the shared volume',
    }),
    yes: Flags.boolean({
      char: 'y',
      default: false,
      description: 'Do not ask before changing',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvDatabases);
    if (!flags.json) printContextBanner();
    const config = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: config.getApiUrlOrThrow(),
      apiKey: config.getApiKeyOrThrow(),
    });
    try {
      let view = await api.get<PlatformDatabasesView>(PATH);
      if (flags.move) view = await this.move(api, view, flags.yes);
      if (flags['remove-earlier-copies']) {
        view = await this.remove(api, view, flags.yes);
      }
      if (flags.json) this.log(JSON.stringify(view, null, 2));
      else this.show(view);
    } catch (error) {
      if (error?.name === 'ExitPromptError') return;
      const said = error?.response?.data?.message ?? error?.message;
      this.error(Array.isArray(said) ? said.join('. ') : said, { exit: 1 });
    }
  }

  private async move(
    api: ApiClient,
    view: PlatformDatabasesView,
    yes: boolean,
  ): Promise<PlatformDatabasesView> {
    if (view.place === 'server') return view;
    if (!view.canMove) throw new Error(view.whyNot ?? view.says);
    if (!view.lastBackupAt) {
      this.log(chalk.yellow(`\n   ! ${NO_BACKUP}`));
    }
    const agreed =
      yes ||
      (await confirm({
        message:
          'Flui will be off for a minute or two. Applications keep running. Move its databases now?',
        default: false,
      }));
    if (!agreed) return view;
    const started = await api.post<PlatformDatabasesView>(`${PATH}/move`, {});
    const spinner = ora('Checking the server').start();
    const after = await followMove(started.move?.startedAt ?? null, {
      view: () => api.get<PlatformDatabasesView>(PATH),
      log: (line) => {
        spinner.text = line;
      },
    });
    if (!after) {
      spinner.fail('Flui did not answer again');
      throw new Error(
        'The server keeps what happened in /var/lib/flui/databases-move/log. The data on the shared volume was not touched.',
      );
    }
    if (after.move?.state === 'moved') {
      spinner.succeed(after.move.says);
      return after;
    }
    spinner.fail(after.move?.says ?? after.says);
    this.exit(1);
  }

  private async remove(
    api: ApiClient,
    view: PlatformDatabasesView,
    yes: boolean,
  ): Promise<PlatformDatabasesView> {
    if (!view.earlierCopies) {
      this.log('\n   There are no earlier files to delete.');
      return view;
    }
    const agreed =
      yes ||
      (await confirm({
        message:
          'Delete the files the databases left on the shared volume? They cannot be brought back.',
        default: false,
      }));
    return agreed
      ? api.delete<PlatformDatabasesView>(`${PATH}/earlier-copies`)
      : view;
  }

  private show(view: PlatformDatabasesView): void {
    const mark =
      view.place === 'server' ? chalk.green('✔') : chalk.yellow('!');
    this.log(`\n   ${mark} ${view.says}`);
    if (view.canMove) {
      this.log(
        chalk.dim(`     Run ${chalk.cyan('flui env databases --move')}.`),
      );
    } else if (view.whyNot) this.log(chalk.dim(`     ${view.whyNot}`));
    if (view.earlierCopies) {
      this.log(
        chalk.dim(
          `     The files from before the move are still on the shared volume: ${chalk.cyan('flui env databases --remove-earlier-copies')}.`,
        ),
      );
    }
    this.log(
      view.lastBackupAt
        ? chalk.dim(
            `     Flui was last backed up on ${new Date(view.lastBackupAt).toLocaleString()}.`,
          )
        : chalk.yellow(`     ${NO_BACKUP}`),
    );
    this.log('');
  }
}

const NO_BACKUP =
  'Flui has no backup of its own: if its server is lost, what Flui knows is lost with it.';
