import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import { fluiCommand } from '../../lib/flui-command';
import { StackClient, StackSuggestion } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { findApplicationId } from '../../lib/stack-refs';
import { reasonOf } from '../../lib/stack-view';

export default class StackSuggest extends Command {
  static readonly description =
    'What could go in a stack with an application, from how your applications already use each other. It names the variable that points at one, never what the variable holds, and groups nothing.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> web',
    '<%= config.bin %> <%= command.id %> web --project web-team --json',
  ];
  static readonly args = {
    app: Args.string({
      description: 'Application name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackSuggest);
    if (!flags.json) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const stacks = await client.list(project.id);
    const applicationId = findApplicationId(stacks, args.app);
    const found = await client.suggest(project.id, applicationId);
    if (flags.json) {
      this.log(JSON.stringify(found, null, 2));
      return;
    }
    if (found.components.length + found.sharedDependencies.length === 0) {
      this.log(
        `\n   ${args.app} uses no other application Flui knows of, and none uses it.\n`,
      );
      return;
    }
    this.print('Could be in the same stack', found.components);
    this.print(
      'Could be shared: in another project or another stack',
      found.sharedDependencies,
    );
    if (found.components.length > 0) {
      const apps = stacks
        .flatMap((s) => s.components.flatMap((c) => c.applications))
        .filter((a) => a.id === applicationId)
        .concat(found.components as never[])
        .map((a) => `--app ${a.slug}`)
        .join(' ');
      this.log(
        `\n   ${chalk.dim('To group them:')} ${fluiCommand(`stack create <name> --project ${project.slug} ${apps}`)}`,
      );
    }
    this.log('');
  }

  private print(title: string, suggestions: StackSuggestion[]): void {
    if (suggestions.length === 0) return;
    this.log(`\n   ${title}`);
    for (const suggestion of suggestions) {
      this.log(
        `     ${chalk.bold(suggestion.name)}  ${suggestion.slug}  ${chalk.dim(reasonOf(suggestion))}`,
      );
    }
  }
}
