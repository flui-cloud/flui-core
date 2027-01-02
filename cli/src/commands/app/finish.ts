import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { CliAppService } from '../../lib/services/cli-app.service';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { SeveralPartsError } from '../../lib/app-by-name';
import { followInstall } from '../../lib/follow-install';

export default class AppFinish extends Command {
  static readonly description =
    'Finish the setup of a catalog app that stopped short: it took too long to start, or one of its last steps failed. What is already there is kept';

  static readonly examples = ['<%= config.bin %> <%= command.id %> metabase'];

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
    detach: Flags.boolean({
      char: 'd',
      description: 'Return once the request is accepted, without waiting',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppFinish);
    const spinner = ora(`Finishing the setup of "${args.name}"…`).start();
    try {
      const { id: clusterId } = await resolveClusterRef(flags.cluster);
      const service = await CliAppService.create(clusterId);
      const { id } = await service
        .getAppByName(args.name)
        .catch((error: unknown) => {
          if (error instanceof SeveralPartsError) return error.parts[0];
          throw error;
        });
      const { catalogInstallId } = await service.getAppDetail(id);
      if (!catalogInstallId) {
        throw new Error('This app was not installed from the catalog.');
      }
      const { status } = await service.getInstallStatus(catalogInstallId);
      if (status === 'RUNNING') {
        spinner.succeed(
          `The setup of "${args.name}" has nothing left to finish`,
        );
        return;
      }
      if (status === 'FAILED') await service.resumeInstall(catalogInstallId);
      if (flags.detach) {
        spinner.succeed(`Finishing the setup of "${args.name}"`);
        return;
      }
      const end = await followInstall(() =>
        service.getInstallStatus(catalogInstallId),
      );
      if (end.status === 'FAILED') throw new Error(end.errorMessage);
      if (end.status !== 'RUNNING') {
        spinner.warn('Still under way. Look again in a few minutes.');
        return;
      }
      spinner.succeed(`The setup of "${args.name}" is finished`);
    } catch (error: any) {
      spinner.fail('The setup is not finished');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }
  }
}
