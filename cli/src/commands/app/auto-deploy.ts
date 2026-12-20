import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { CliAppService } from '../../lib/services/cli-app.service';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class AppAutoDeploy extends Command {
  static readonly description =
    'Show or change whether each push to the branch releases itself.\n\n' +
    'A push to the branch always builds a new version and records it. With auto-deploy off ' +
    '(the default) that version waits for you to release it with "flui app redeploy". ' +
    'With it on, each new build is released as soon as it succeeds; a version you release by ' +
    'hand stays until the next push builds a newer one.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-api',
    '<%= config.bin %> <%= command.id %> my-api --off',
    '<%= config.bin %> <%= command.id %> my-api --on',
  ];

  static readonly args = {
    name: Args.string({
      description: 'Application name or slug',
      required: true,
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster name or ID (default: auto-detect when only one cluster exists)',
    }),
    on: Flags.boolean({
      description:
        'Release every new successful build of the branch automatically',
      exclusive: ['off'],
    }),
    off: Flags.boolean({
      description:
        'Record new builds without releasing them; you release by hand',
      exclusive: ['on'],
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppAutoDeploy);
    const wanted = flags.on ? true : flags.off ? false : null;
    const spinner = ora(
      wanted === null
        ? `Reading auto-deploy for "${args.name}"...`
        : `Turning auto-deploy ${wanted ? 'on' : 'off'} for "${args.name}"...`,
    ).start();

    try {
      const { id: clusterId } = await resolveClusterRef(flags.cluster);
      const service = await CliAppService.create(clusterId);
      const listed = await service.getAppByName(args.name);
      // Re-read in full: the cluster listing does not carry deployOnPush, and a
      // missing field would be reported as "off" — the wrong answer, silently.
      const app = await service.getApp(listed.id);
      if (app.deployOnPush === undefined) {
        throw new Error(
          `This installation did not report deployOnPush for "${args.name}". ` +
            'It is too old to know the policy; upgrade it before trusting an answer here.',
        );
      }

      if (wanted === null) {
        spinner.stop();
        this.report(args.name, app.deployOnPush === true);
        return;
      }

      if (app.deployOnPush === wanted) {
        spinner.info(
          `Auto-deploy is already ${wanted ? 'on' : 'off'} for "${args.name}"`,
        );
        return;
      }

      const updated = await service.setDeployOnPush(app.id, wanted);
      spinner.succeed(
        `Auto-deploy ${wanted ? 'on' : 'off'} for "${args.name}"`,
      );
      this.report(args.name, updated.deployOnPush === true);
    } catch (error: any) {
      spinner.fail('Failed to read or change auto-deploy');
      this.error(error.message);
    }
  }

  private report(name: string, on: boolean): void {
    console.log('');
    console.log(
      `  ${chalk.bold('Auto-deploy:')}  ${
        on
          ? chalk.yellow('on — follows the branch')
          : chalk.green('off — manual releases')
      }`,
    );
    console.log('');
    console.log(
      on
        ? chalk.dim(
            `  Each push to the branch builds a version and releases it once the build succeeds.\n` +
              `  A version you release by hand stays until the next push. To stop following\n` +
              `  the branch:\n` +
              `    flui app auto-deploy ${name} --off`,
          )
        : chalk.dim(
            `  Each push to the branch builds a version and records it without releasing it.\n` +
              `  List the versions and release the one you want:\n` +
              `    flui app versions ${name}\n` +
              `    flui app redeploy ${name} <version>`,
          ),
    );
    console.log('');
  }
}
