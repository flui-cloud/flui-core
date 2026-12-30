import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import {
  ComponentInput,
  SharedInput,
  StackClient,
  StackDetail,
} from '../../lib/stack-client';
import { projectFlag, sharedFlags } from '../../lib/stack-flags';
import {
  componentInput,
  findComponent,
  findSavedStack,
  sharedInputs,
} from '../../lib/stack-refs';
import { previewFilesGo, stackLines } from '../../lib/stack-view';

export default class StackEdit extends Command {
  static readonly description =
    'Change which applications are in a stack and what it shares. Nothing restarts; an application taken out keeps running.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop --add worker --remove old-api',
    '<%= config.bin %> <%= command.id %> shop --shared mail=mailpit --unshare cdn',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    add: Flags.string({
      multiple: true,
      description:
        'An application to put in, by name, short name or id. Add =name to say what the stack calls it',
    }),
    remove: Flags.string({
      multiple: true,
      description:
        'A component to take out, by its name in the stack or by its application. It keeps running',
    }),
    ...sharedFlags,
    unshare: Flags.string({
      multiple: true,
      description: 'Name of a shared dependency to take off the list',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackEdit);
    const sharing = [
      ...(flags.shared ?? []),
      ...(flags['shared-address'] ?? []),
      ...(flags.ask ?? []),
      ...(flags.unshare ?? []),
    ];
    if (!flags.add && !flags.remove && sharing.length === 0) {
      this.error('Say what to change: --add, --remove, --shared or --unshare.');
    }
    if (!flags.json) printContextBanner();

    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const stacks = await client.list(project.id);
    const { id } = findSavedStack(stacks, args.stack);
    const before = await client.get(project.id, id);

    const components = [
      ...this.left(before, flags.remove ?? []),
      ...(flags.add ?? []).map((app) => componentInput(stacks, app)),
    ];
    if (components.length === 0) {
      this.error(
        'That would leave the stack empty. To drop the group and keep its applications: flui stack dissolve',
      );
    }
    const after = await client.setComponents(project.id, id, {
      components,
      ...(sharing.length > 0
        ? {
            sharedDependencies: await sharedInputs(
              client,
              stacks,
              flags,
              this.stillShared(before, flags.unshare ?? []),
            ),
          }
        : {}),
    });
    if (flags.json) {
      this.log(JSON.stringify(after, null, 2));
      return;
    }
    this.log('');
    for (const line of stackLines(after)) this.log(line);
    const stays = new Set(
      after.components.flatMap((c) => c.applications.map((a) => a.id)),
    );
    const files = previewFilesGo(before, (id) => !stays.has(id));
    if (files) this.log(`\n   ${files}`);
    for (const name of flags.unshare ?? []) {
      if (after.sharedDependencies.some((d) => d.name === name)) {
        this.log(
          chalk.yellow(
            `\n   "${name}" stays: it is an application you cannot open. Ask someone who can to take it off.`,
          ),
        );
      }
    }
    this.log('');
  }

  private left(stack: StackDetail, removed: string[]): ComponentInput[] {
    const out = new Set(
      removed.map((ref) => {
        const component = findComponent(stack.components, ref);
        if (!component) {
          this.error(`"${ref}" is not a component of ${stack.name}.`);
        }
        return component;
      }),
    );
    return stack.components
      .filter((c) => !out.has(c))
      .map((c) => ({ applicationId: c.applications[0].id, name: c.name }));
  }

  /** Flui keeps by itself the ones this person cannot see, so they are not sent back. */
  private stillShared(stack: StackDetail, unshared: string[]): SharedInput[] {
    const unknown = unshared.find(
      (name) => !stack.sharedDependencies.some((d) => d.name === name),
    );
    if (unknown)
      this.error(`${stack.name} shares nothing called "${unknown}".`);
    return stack.sharedDependencies
      .filter((d) => !d.unavailable && !unshared.includes(d.name))
      .map((d) => ({
        name: d.name,
        ...(d.applicationId
          ? { applicationId: d.applicationId }
          : { address: d.address }),
        onCopy: d.onCopy,
      }));
  }
}
