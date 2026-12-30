import { Args, Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { StackClient } from '../../lib/stack-client';
import { projectFlag, sharedFlags } from '../../lib/stack-flags';
import { componentInput, sharedInputs } from '../../lib/stack-refs';
import { stackLines } from '../../lib/stack-view';

export default class StackCreate extends Command {
  static readonly description =
    'Group applications you already have into a stack. They must be in one project and on one cluster; they can come from different repositories. Nothing restarts or changes.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop --app web --app api --app postgres',
    '<%= config.bin %> <%= command.id %> Shop --app web=front --app api --shared mail=team-b/mailpit',
    '<%= config.bin %> <%= command.id %> Shop --app web --shared-address payments=https://api.example.com --ask payments',
  ];
  static readonly args = {
    name: Args.string({ description: 'Stack name', required: true }),
  };
  static readonly flags = {
    project: projectFlag,
    app: Flags.string({
      multiple: true,
      required: true,
      description:
        'An application, by name, short name or id. Add =name to say what the stack calls it. One installed from the catalog with others brings them all',
    }),
    ...sharedFlags,
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackCreate);
    if (!flags.json) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const stacks = await client.list(project.id);
    const stack = await client.create(project.id, {
      name: args.name,
      components: flags.app.map((app) => componentInput(stacks, app)),
      sharedDependencies: await sharedInputs(client, stacks, flags),
    });
    if (flags.json) {
      this.log(JSON.stringify(stack, null, 2));
      return;
    }
    this.log('\n   Created');
    for (const line of stackLines(stack)) this.log(line);
    this.log('');
  }
}
