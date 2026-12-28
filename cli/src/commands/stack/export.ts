import * as fs from 'node:fs';
import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import { StackClient } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { findStack } from '../../lib/stack-refs';

export default class StackExport extends Command {
  static readonly description =
    'Write a stack to a file you can keep in a repository and import in another project or installation. It says where each application comes from, never how it is configured: that stays in its flui.yaml. Variables you have to fill in are listed by name, without their values.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --output - > shop.stack.yaml',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    output: Flags.string({
      char: 'o',
      description:
        'File to write, or - to print it. Default: the name of the stack, here',
    }),
    force: Flags.boolean({
      default: false,
      description: 'Replace the file if it is there',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackExport);
    const printed = flags.json || flags.output === '-';
    if (!printed) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const stack = findStack(await client.list(project.id), args.stack);
    const file = await client.export(project.id, stack.id);
    if (flags.json) {
      this.log(JSON.stringify(file, null, 2));
      return;
    }
    if (flags.output === '-') {
      this.log(file.manifest.trimEnd());
      for (const note of file.notes) this.logToStderr(`! ${note}`);
      return;
    }
    const path = flags.output ?? file.fileName;
    if (fs.existsSync(path) && !flags.force) {
      throw new Error(
        `${path} is already there. Replace it with --force, or name another file with --output.`,
      );
    }
    fs.writeFileSync(path, file.manifest);
    this.log(`\n   ${chalk.bold(stack.name)} is in ${path}`);
    for (const note of file.notes) this.log(chalk.yellow(`   ! ${note}`));
    this.log(`\n   Import it with: flui stack import ${path}\n`);
  }
}
