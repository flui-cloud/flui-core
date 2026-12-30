import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { dataCheckedFlag, outputFlag } from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import { openPreviews } from '../../../lib/stack-previews';

export default class StackPreviewRequest extends Command {
  static readonly description =
    'Ask for the temporary instance of one pull request at its last commit, whatever the settings are: a new one, the one there is brought to that commit, one that was removed, or another try of one that stopped, with --data-checked when its data needs a check. Previews have to be set up for the component first, and a pull request from a fork is refused unless an administrator allowed forks for this stack.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop 42',
    '<%= config.bin %> <%= command.id %> shop 42 --repository acme/shop',
    '<%= config.bin %> <%= command.id %> shop 42 --data-checked',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
    number: Args.integer({
      description: 'The number of the pull request',
      required: true,
      min: 1,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    repository: Flags.string({
      description:
        'Its repository, such as acme/shop. Needed when previews are set up in more than one',
    }),
    'data-checked': dataCheckedFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewRequest);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const asked = await previews.request(project.id, stack.id, {
      number: args.number,
      ...(flags.repository ? { repository: flags.repository } : {}),
      ...(flags['data-checked'] ? { dataChecked: true } : {}),
    });
    if (json) {
      this.log(JSON.stringify(asked, null, 2));
      return;
    }
    this.log(
      `\n   Asked for ${chalk.bold(`${asked.repository}#${asked.number}`)} at ${asked.commit.slice(0, 7)}.${asked.note ? ` ${asked.note}` : ''}`,
    );
    this.log(
      `   It goes on by itself. Follow it with: flui stack preview show ${stack.slug} --project ${project.slug}\n`,
    );
  }
}
