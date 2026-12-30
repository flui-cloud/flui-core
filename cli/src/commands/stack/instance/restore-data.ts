import { Command } from '@oclif/core';
import { renewInstanceData } from '../../../lib/renew-instance-data';
import {
  instanceArg,
  noWaitFlag,
  outputFlag,
  yesFlag,
} from '../../../lib/stack-copy-input';
import { aboutMinutes, moment } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';

export default class StackInstanceRestoreData extends Command {
  static readonly description =
    'Put back all the data of a temporary instance, databases and files, as it was before an update made with --save-data, and the versions that ran then. The stack it came from does not change.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 --yes -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceRestoreData);
    const ok = await renewInstanceData(
      args.instance,
      flags,
      {
        from: 'restore',
        warning: ({ name, data }) => {
          if (!data.savedAt) {
            throw new Error(
              `Nothing is saved for ${name}. Its data is saved by an update with --save-data. To start again from nothing: flui stack instance recreate-data`,
            );
          }
          return [
            `All the data of ${name} goes back to ${moment(data.savedAt)}, and its components to the versions that ran then.`,
            'What was written since is lost.',
            ...(data.restoreMinutes
              ? [
                  `All of it stops meanwhile, for ${aboutMinutes(data.restoreMinutes)}.`,
                ]
              : []),
            ...(data.notKept ?? []),
          ];
        },
      },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }
}
