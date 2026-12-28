import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { CliAppService } from '../../lib/services/cli-app.service';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { composeImageRef } from '../../lib/image-ref';

export default class AppRedeploy extends Command {
  static readonly description =
    'Redeploy an application from an existing image (tag or digest), without rebuilding.\n\n' +
    'Going back to an earlier version this way brings back its image only: variables, resources, ' +
    'configuration files and volumes stay as they are now.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-api a1cac27',
    '<%= config.bin %> <%= command.id %> my-api sha256:812bdfd0a833...',
    '<%= config.bin %> <%= command.id %> my-api --build <buildId>',
  ];

  static readonly args = {
    name: Args.string({
      description: 'Application name or slug',
      required: true,
    }),
    target: Args.string({
      description: 'Tag, short digest (12+ hex), or full sha256:<digest>',
      required: false,
    }),
  };

  static readonly flags = {
    cluster: Flags.string({ char: 'c' }),
    build: Flags.string({
      description:
        'Deploy from an existing build id (alternative to tag/digest)',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppRedeploy);

    if (!flags.build && !args.target) {
      this.error('Provide either a tag/digest argument or --build <buildId>.');
    }

    const spinner = ora(`Triggering redeploy for "${args.name}"...`).start();
    try {
      const { id: clusterId } = await resolveClusterRef(flags.cluster);
      const service = await CliAppService.create(clusterId);
      const app = await service.getAppByName(args.name);

      if (flags.build) {
        await service.deployFromBuild(app.id, flags.build);
        spinner.succeed(
          `Redeploy triggered for ${app.name} from build ${flags.build}`,
        );
        this.printWhatStays(args.name);
        return;
      }

      // The registry route knows only images this platform built from a
      // repository, and judges by ownership. An application from an image or
      // the catalog, or a system one, goes the way the dashboard goes.
      if (app.userId && app.sourceType === 'git_build') {
        await service.redeployTag(app.id, args.target);
      } else {
        await service.deployImageRef(
          app.id,
          composeImageRef(app.imageRef, args.target),
        );
      }
      spinner.succeed(
        `Redeploy triggered for ${app.name} with image "${args.target}"`,
      );
      this.printWhatStays(args.name);
    } catch (error: any) {
      spinner.fail('Redeploy failed');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }
  }

  private printWhatStays(name: string): void {
    console.log(
      chalk.dim(
        '\n  Only the image changes: variables, resources, configuration files and volumes stay as they are now.\n' +
          `  Run "flui app releases ${name}" to see how the rollout went.\n`,
      ),
    );
  }
}
