import { Command, Flags } from '@oclif/core';
import { confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import {
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
  describeNameServers,
} from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import {
  Answering,
  RescueLook,
  readWhole,
} from 'src/modules/name-servers/name-servers-rescue.scripts';
import { printContextBanner } from '../../../lib/context-banner';
import { chosenWith } from '../../../lib/name-servers-flag';
import { closeNestApp, getNestApp } from '../../../lib/nest-app';
import {
  OnServer,
  lookAtNames,
  planFor,
  rescueNames,
  written,
} from '../../../lib/rescue-name-servers';
import {
  ResolvedSshTarget,
  resolveSshTarget,
} from '../../../lib/resolve-ssh-target';
import { CliSshService } from '../../../services/cli-ssh.service';

export default class DnsResolversRestore extends Command {
  static readonly description =
    'Put working name servers back when Flui no longer answers. It goes straight to the server over SSH, so it ' +
    'works while the dashboard and the API are down. It takes the ones from before the last change when they ' +
    'answer, or else the standard ones, and changes nothing when names are found. ' +
    'While Flui answers, use `flui dns resolvers set`.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --to 10.0.0.53,9.9.9.10',
  ];

  static readonly flags = {
    cluster: Flags.string({
      description: 'Cluster name. Default: the one Flui runs on',
    }),
    to: Flags.string({
      description:
        'Choose them yourself: a ready choice, "provider", or addresses separated by commas',
    }),
    yes: Flags.boolean({
      char: 'y',
      default: false,
      description: 'Do not ask before changing',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(DnsResolversRestore);
    printContextBanner();
    const asked =
      flags.to === undefined ? { choice: null } : chosenWith(flags.to);
    if ('wrong' in asked) return this.error(asked.wrong, { exit: 1 });

    try {
      await this.restore(flags, asked.choice);
    } catch (error) {
      if ((error as Error).name === 'ExitPromptError') return;
      throw error;
    } finally {
      await closeNestApp();
    }
  }

  private async restore(
    flags: { cluster?: string; yes: boolean },
    asked: NameServersChoice | null,
  ): Promise<void> {
    const app = await getNestApp();
    const spinner = ora('Asking the server which name servers answer').start();
    let on: OnServer;
    let look: RescueLook;
    let server: ResolvedSshTarget;
    try {
      server = await resolveSshTarget(
        flags.cluster ? `${flags.cluster}/master` : 'master',
      );
      on = over(app.get(CliSshService), server);
      look = await lookAtNames(on);
      spinner.stop();
    } catch (error) {
      spinner.fail((error as Error).message);
      return this.exit(1);
    }
    this.show('Now', look.now);
    this.show('Before the last change', look.earlier);

    const plan = planFor(look, asked);
    if (plan.kind === 'fine') {
      this.log(
        chalk.green(
          '\n   Names are found on this server and by its applications. Nothing was changed.',
        ),
      );
      this.log(
        '   If one name alone is missing, choose others yourself with --to.\n',
      );
      return;
    }
    if (plan.kind === 'nobody') {
      this.log(
        chalk.red(
          '\n   No name server answers this server, not even the public ones, so other addresses would not help.',
        ),
      );
      this.log(
        '   Check that it reaches the internet and that nothing blocks port 53 on the way out. Nothing was changed.\n',
      );
      return this.exit(1);
    }

    const choice = plan.kind === 'restart' ? null : plan.choice;
    this.log('');
    this.log(
      choice
        ? `   ${chalk.bold('After:')} ${describeNameServers(choice)}`
        : '   The server finds names and its applications do not: only the DNS of the cluster has to start again.',
    );
    this.log('');
    if (
      !flags.yes &&
      !(await confirm({
        message: choice
          ? `Put these back on ${server.clusterName}?`
          : `Start the DNS of ${server.clusterName} again?`,
        default: true,
      }))
    ) {
      return;
    }
    await this.carryOut(on, choice, server.clusterName);
  }

  private async carryOut(
    on: OnServer,
    choice: NameServersChoice | null,
    cluster: string,
  ): Promise<void> {
    const spinner = ora('Starting').start();
    try {
      const went = await rescueNames(on, choice, (line) => {
        spinner.text = line;
        spinner.render();
      });
      if (went.names) spinner.succeed('Names are found again');
      else spinner.warn('Applications do not find names yet');
      for (const line of went.left) this.log(chalk.yellow(`   ! ${line}`));
      if (choice) {
        this.log(
          chalk.dim(
            `\n   Flui still has the other choice on record, and servers added later would get it. Once it answers:`,
          ),
        );
        this.log(
          `   ${chalk.cyan(`flui dns resolvers set ${written(choice)} --cluster ${cluster}`)}`,
        );
      }
      this.log('');
      if (!went.names) this.exit(1);
    } catch (error) {
      if ((error as { oclif?: unknown }).oclif) throw error;
      spinner.fail((error as Error).message);
      this.exit(1);
    }
  }

  private show(title: string, all: Answering[]): void {
    if (!all.length) return;
    this.log(`\n   ${chalk.bold(title)}`);
    for (const { address, answers } of all) {
      const name =
        address === PROVIDER_NAME_SERVERS ? "the provider's own" : address;
      this.log(
        `   ${answers ? chalk.green('✔') : chalk.red('✖')} ${name}${answers ? '' : chalk.dim('  does not answer')}`,
      );
    }
  }
}

function over(ssh: CliSshService, { target, jump }: ResolvedSshTarget) {
  const shell = target.user === 'root' ? 'bash -s' : 'sudo -n bash -s';
  return (script: string, limitMs: number): Promise<string> =>
    ssh.sshExec(
      target.host,
      shell,
      target.user,
      target.port,
      jump,
      readWhole(script),
      limitMs,
    );
}
