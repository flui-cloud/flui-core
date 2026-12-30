import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import {
  ComponentRelease,
  ReleaseOutcome,
  releaseEach,
  releasesOf,
} from '../../../lib/instance-release';
import { previewLines } from '../../../lib/promotion-view';
import { confirmPrompt } from '../../../lib/prompts';
import { CliAppService } from '../../../lib/services/cli-app.service';
import {
  instanceArg,
  outputFlag,
  yesFlag,
} from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import { findInstance, openProject } from '../../../lib/stack-instances';

const ACCEPT = 'accept-unknown-build-values';

export default class StackInstancePromote extends Command {
  static readonly description =
    'Release on the permanent applications of a stack the versions tried in one of its temporary instances: the same images, without building them again.\n\n' +
    'Every component whose version differs is checked first, and nothing starts unless all of them can be released. They are then released one after the other, each as an ordinary release that can be rolled back. A version built for a pull request cannot be released this way.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2 --dry-run',
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> k3x9q2 --component api --yes -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    component: Flags.string({
      multiple: true,
      description:
        'Release this component only, by its name in the stack (default: each one whose version differs)',
    }),
    'dry-run': Flags.boolean({
      description: 'Only show what would happen',
      default: false,
    }),
    yes: yesFlag,
    [ACCEPT]: Flags.boolean({
      description:
        'Release even when Flui does not know whether an image holds values it was built with',
      default: false,
    }),
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstancePromote);
    const json = flags.output === 'json';
    if (json && !flags.yes && !flags['dry-run']) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { copies, stacks, project } = opened;
    const { id } = await findInstance(opened, args.instance);
    const instance = await copies.get(project.id, id);
    if (!instance.stackId) {
      this.error(
        `The stack ${instance.name} came from is gone, so there is nothing to release it on.`,
        { exit: 1 },
      );
    }
    const stack = await stacks.get(project.id, instance.stackId);
    const apps = await CliAppService.create(stack.clusterId);
    const { releases, unknown: unrecorded } = await releasesOf(
      apps,
      instance,
      stack,
      flags.component,
    );
    const possible = releases.every(({ preview }) => preview.possible);

    if (json && (flags['dry-run'] || !possible || !releases.length)) {
      this.log(
        JSON.stringify({ possible, releases, unknown: unrecorded }, null, 2),
      );
    }
    if (!json) {
      this.tellPlan(stack.name, instance.name, releases, unrecorded, possible);
    }
    if (!releases.length) return;
    if (!possible) this.exit(1);
    if (flags['dry-run']) return;

    const unknown = releases.some(({ preview }) => preview.confirmation);
    if (unknown && !flags[ACCEPT] && flags.yes) {
      this.error(
        `${releases.flatMap(({ preview }) => preview.confirmation?.message ?? []).join(' ')} Pass --${ACCEPT} to confirm it.`,
        { exit: 1 },
      );
    }
    const names = releases.map((r) => r.preview.to.name).join(', ');
    if (
      !flags.yes &&
      !(await confirmPrompt(
        `Release on ${names}${unknown && !flags[ACCEPT] ? ' anyway' : ''}?`,
        false,
      ))
    ) {
      return this.log('\n   Nothing changed.\n');
    }

    const outcome = await releaseEach(apps, releases, true);
    if (json) {
      this.log(JSON.stringify({ possible, released: outcome }, null, 2));
    } else this.tellOutcome(outcome);
    if (outcome.some((o) => o.error)) this.exit(1);
  }

  private tellPlan(
    stack: string,
    instance: string,
    releases: ComponentRelease[],
    unrecorded: string[],
    possible: boolean,
  ): void {
    if (unrecorded.length) {
      this.log(
        `\n   Left as they are, because Flui has no record of their exact image: ${unrecorded.join(', ')}`,
      );
    }
    if (releases.length) this.show(releases, possible);
    else {
      this.log(
        `\n   ${stack} already runs what ${instance} runs. Nothing to release.\n`,
      );
    }
  }

  private tellOutcome(outcome: ReleaseOutcome[]): void {
    this.log('');
    for (const { component, error } of outcome) {
      this.log(
        `   ${chalk.bold(component)}  ${error ? chalk.red(`not released: ${error}`) : chalk.green('release started')}`,
      );
    }
    this.log(
      chalk.dim(
        outcome.some((o) => o.error)
          ? '\n   The stack now runs only part of what was tried together. Run this again for the rest, or roll back what started.\n'
          : '\n   Follow each one with: flui app releases <application>\n',
      ),
    );
  }

  private show(releases: ComponentRelease[], possible: boolean): void {
    const together = new Set(releases.map((r) => r.applicationId));
    for (const { preview } of releases) {
      const rest = preview.alsoToRelease ?? [];
      const complete = rest.every((r) => together.has(r.applicationId));
      const { noted } = preview;
      const warnings =
        noted && complete
          ? noted
              .filter(({ code }) => code !== 'OTHERS_NOT_RELEASED')
              .map(({ message }) => message)
          : preview.warnings;
      for (const line of previewLines({ ...preview, warnings })) this.log(line);
      if (preview.confirmation) {
        this.log(chalk.yellow(`  ${preview.confirmation.message}\n`));
      }
    }
    if (!possible) {
      this.log(
        '   Nothing was released: all of them have to be possible. To release some only, name them with --component.\n',
      );
    }
  }
}
