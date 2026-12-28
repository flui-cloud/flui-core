import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { previewLines } from '../../lib/promotion-view';
import { confirmPrompt } from '../../lib/prompts';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { CliAppService } from '../../lib/services/cli-app.service';

const ACCEPT = 'accept-unknown-build-values';

export default class AppPromote extends Command {
  static readonly description =
    'Release on one application the exact image another one runs, without building it again.\n\n' +
    'Only the image goes over: variables, secrets, settings, volumes and data stay as they are. ' +
    'It is an ordinary release, so it is in the history and can be rolled back.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop-staging shop',
    '<%= config.bin %> <%= command.id %> shop-staging shop --revision 7',
    '<%= config.bin %> <%= command.id %> shop-staging shop --dry-run',
    '<%= config.bin %> <%= command.id %> shop-staging shop --to-cluster production --yes',
  ];

  static readonly args = {
    from: Args.string({
      description: 'Application the version comes from, by name or slug',
      required: true,
    }),
    to: Args.string({
      description: 'Application that receives it, by name or slug',
      required: true,
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster of the application the version comes from',
    }),
    'to-cluster': Flags.string({
      description:
        'Cluster of the application that receives it, when it is another one',
    }),
    revision: Flags.integer({
      min: 1,
      description:
        'Version to promote, by its revision number (default: the one in use)',
    }),
    'dry-run': Flags.boolean({
      description: 'Only show what would happen',
      default: false,
    }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Do not ask for confirmation',
      default: false,
    }),
    [ACCEPT]: Flags.boolean({
      description:
        'Promote even when Flui does not know whether the image holds values it was built with',
      default: false,
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppPromote);
    try {
      await this.promote(args, flags);
    } catch (error: any) {
      if (error.oclif) throw error;
      this.error(error.message, { exit: 1 });
    }
  }

  private async promote(
    args: { from: string; to: string },
    flags: Record<string, any>,
  ): Promise<void> {
    const { id: clusterId } = await resolveClusterRef(flags.cluster);
    const source = await CliAppService.create(clusterId);
    const target = flags['to-cluster']
      ? await CliAppService.create(
          (await resolveClusterRef(flags['to-cluster'])).id,
        )
      : source;
    const from = await source.getAppByName(args.from);
    const to = await target.getAppByName(args.to);
    const preview = await target.getPromotionPreview(
      to.id,
      from.id,
      flags.revision,
    );

    if (flags.json && (flags['dry-run'] || !preview.possible)) {
      this.log(JSON.stringify(preview, null, 2));
    }
    if (!flags.json) for (const line of previewLines(preview)) this.log(line);
    if (!preview.possible) this.exit(1);
    const { confirmation } = preview;
    if (flags['dry-run']) {
      if (confirmation && !flags.json) {
        this.log(chalk.yellow(`  ${confirmation.message}\n`));
      }
      return;
    }

    let accepted = !!flags[ACCEPT];
    if (confirmation && !accepted) {
      if (flags.yes || flags.json) {
        this.error(`${confirmation.message} Pass --${ACCEPT} to confirm it.`, {
          exit: 1,
        });
      }
      this.log(chalk.yellow(`  ${confirmation.message}\n`));
      accepted = await confirmPrompt('Promote it anyway?', false);
      if (!accepted) return this.log('\n  Nothing changed.\n');
    } else if (
      !flags.yes &&
      !(await confirmPrompt(`Release it on ${to.name}?`, false))
    ) {
      return this.log('\n  Nothing changed.\n');
    }

    const { version } = preview.from;
    const operation = await target.promote(to.id, from.id, {
      revisionNumber: version.revisionNumber,
      digest: version.digest,
      ...(confirmation && { acceptUnknownBuildValues: accepted }),
    });
    if (flags.json) {
      this.log(
        JSON.stringify(
          {
            operationId: operation.id,
            applicationId: to.id,
            fromApplicationId: from.id,
            version,
          },
          null,
          2,
        ),
      );
      return;
    }
    this.log(
      `\n  ${chalk.green('Release started')} on ${chalk.bold(to.name)}.` +
        chalk.dim(`\n  Run "flui app releases ${args.to}" to follow it.\n`),
    );
  }
}
