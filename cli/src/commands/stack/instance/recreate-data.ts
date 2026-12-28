import { Command } from '@oclif/core';
import {
  renewInstanceData,
  renewWithRealData,
} from '../../../lib/renew-instance-data';
import {
  instanceArg,
  noWaitFlag,
  outputFlag,
  yesFlag,
} from '../../../lib/stack-copy-input';
import { realDataFlags } from '../../../lib/stack-real-data';
import { projectFlag } from '../../../lib/stack-flags';

export default class StackInstanceRecreateData extends Command {
  static readonly description =
    'Throw away the data of a temporary instance and make it again: empty, then with the steps flui.yaml has for new data, sample data included. With --with-data, it is filled with the data of the original instead, as it is now or from a backup. That is also how to have it copied again after a copy that failed and was removed. The stack it came from does not change.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 --yes -o json',
    '<%= config.bin %> <%= command.id %> k3x9q2 --with-data',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    ...realDataFlags,
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceRecreateData);
    const log = (line: string) => this.log(line);
    if (flags['with-data']) {
      if (!(await renewWithRealData(args.instance, flags, log))) this.exit(1);
      return;
    }
    const ok = await renewInstanceData(
      args.instance,
      flags,
      {
        from: 'recreate',
        warning: ({ name }) => [
          `Everything written in the databases and volumes of ${name} is lost.`,
          'They start empty, and the steps flui.yaml has for new data run again.',
        ],
      },
      log,
    );
    if (!ok) this.exit(1);
  }
}
