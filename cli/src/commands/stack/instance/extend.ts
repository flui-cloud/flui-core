import { Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { endOf, outputFlag, instanceArg } from '../../../lib/stack-copy-input';
import { goneBy, moment } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { findInstance, openProject } from '../../../lib/stack-instances';

export default class StackInstanceExtend extends Command {
  static readonly description =
    'Change when a temporary instance goes away, within the longest life the limits give it. With --for the time is added to the end it has now; an earlier --until brings the end forward.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2 --for 24h',
    '<%= config.bin %> <%= command.id %> k3x9q2 --until 2027-01-31T18:00',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    for: Flags.string({
      description: 'Hours or days to add to its end: 12h, 3d',
      exactlyOne: ['for', 'until'],
    }),
    until: Flags.string({ description: 'Its new end, as a date and time' }),
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceExtend);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { id, expiresAt } = await findInstance(opened, args.instance);
    const now = await opened.copies.change(opened.project.id, id, {
      expiresAt: endOf(flags, new Date(expiresAt)),
    });
    if (json) return this.log(JSON.stringify(now, null, 2));
    const why =
      goneBy(now) === now.expiresAt
        ? ''
        : ', because its pull request is closed. Reopen it to keep the instance';
    this.log(
      `\n   ${now.name} goes away by itself ${moment(goneBy(now))}${why}\n`,
    );
  }
}
