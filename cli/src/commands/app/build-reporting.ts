import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import {
  repairLines,
  repairWarningLines,
  reportingLines,
} from '../../lib/build-reporting';
import { confirmPrompt } from '../../lib/prompts';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { CliAppService } from '../../lib/services/cli-app.service';

export default class AppBuildReporting extends Command {
  static readonly description =
    'Check whether the builds of an application can report back, and repair it.\n\n' +
    'Applications built from one repository used to share a single secret, and adding one could ' +
    'cut the others off. Without --repair this only tells you so. The repair writes a new value ' +
    'on GitHub and gives it to every application that reads it: nothing is built or released. ' +
    'If another Flui installation deploys from the same repository, its shared secret changes too ' +
    'and has to be repaired there: Flui cannot tell whether there is one.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-api',
    '<%= config.bin %> <%= command.id %> my-api --repair',
    '<%= config.bin %> <%= command.id %> my-api --repair --force',
    '<%= config.bin %> <%= command.id %> my-api --repair --yes --json',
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
    repair: Flags.boolean({
      description: 'Replace the shared secret, after showing what it touches',
      default: false,
    }),
    force: Flags.boolean({
      description:
        'Repair even when nothing looks wrong, for instance because the secret was changed on GitHub',
      dependsOn: ['repair'],
    }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Skip confirmation',
      dependsOn: ['repair'],
    }),
    json: Flags.boolean({ description: 'Print the result as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppBuildReporting);
    if (flags.json && flags.repair && !flags.yes) {
      this.error('With --json nothing can be asked: add --yes to repair.');
    }

    const spinner = ora(`Checking the builds of "${args.name}"...`).start();
    try {
      const { id: clusterId } = await resolveClusterRef(flags.cluster);
      const service = await CliAppService.create(clusterId);
      const app = await service.getAppByName(args.name);
      const view = await service.getBuildReporting(app.id);
      spinner.stop();

      if (!flags.json) this.print(reportingLines(app.name, view));

      const wanted = view.needsRepair || (flags.force && view.repository);
      if (!flags.repair || !wanted) {
        if (flags.json) {
          const nothing = { repaired: [], skipped: [] };
          this.printJson(flags.repair ? nothing : view);
        } else if (view.needsRepair) {
          console.log(
            chalk.dim(
              `  Repair it: flui app build-reporting ${args.name} --repair\n`,
            ),
          );
        }
        return;
      }

      if (!flags.json) this.print(repairWarningLines(view));
      if (!flags.yes) {
        const ok = await confirmPrompt(
          `Replace the build secret of ${view.repository} for the applications above?`,
        );
        if (!ok) {
          console.log(chalk.dim('  Aborted. Nothing was changed.'));
          return;
        }
      }

      spinner.start('Replacing the shared secret...');
      const repair = await service.repairBuildReporting(app.id, flags.force);
      spinner.stop();
      if (flags.json) this.printJson(repair);
      else this.print(repairLines(repair));
    } catch (error: any) {
      spinner.fail('Could not check or repair the builds');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }
  }

  private print(lines: string[]): void {
    console.log(
      `\n${lines.map((line) => (line ? `  ${line}` : '')).join('\n')}\n`,
    );
  }

  private printJson(data: unknown): void {
    console.log(JSON.stringify(data, null, 2));
  }
}
