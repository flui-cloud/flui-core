import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import {
  confirmInstancesToo,
  heldBy,
  removeInstancesHelp,
  waitUntilGone,
} from '../../lib/held-instances';
import { ProjectClient } from '../../lib/project-client';
import { printContextBanner } from '../../lib/context-banner';
import { StackCopyClient } from '../../lib/stack-copy-client';

export default class ProjectDelete extends Command {
  static readonly description =
    'Delete a project that holds no applications, and its space on every cluster. Refused while it still holds applications, or while a cluster where it has a space does not answer. Temporary instances in it are listed, and removed only if you say so.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> web-team --yes',
    '<%= config.bin %> <%= command.id %> web-team --yes --remove-instances',
  ];
  static readonly args = {
    project: Args.string({
      description: 'Project slug, id or name',
      required: true,
    }),
  };
  static readonly flags = {
    yes: Flags.boolean({
      description: 'Do not ask for confirmation',
      default: false,
    }),
    'remove-instances': Flags.boolean({
      default: false,
      description: removeInstancesHelp,
    }),
    'no-wait': Flags.boolean({
      default: false,
      description:
        'With temporary instances to remove, return once that is asked. Run the command again when they are gone to delete the project',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ProjectDelete);
    printContextBanner();
    if (!flags.yes) {
      this.error(
        `Deleting a project cannot be undone. Run again with --yes to delete ${args.project}.`,
      );
    }
    const client = ProjectClient.fromConfig();
    const id = await client.resolveId(args.project);
    try {
      await client.remove(id);
    } catch (error) {
      const held = heldBy(error);
      if (!held.length) throw error;
      const agreed = await confirmInstancesToo(
        held,
        {
          name: args.project,
          refusal: (error as Error).message,
          agreed: flags['remove-instances'],
        },
        (line) => this.log(line),
      );
      if (!agreed) {
        this.log('\n   Nothing was deleted.\n');
        return;
      }
      const leaving = await client.remove(
        id,
        held.map((i) => i.id),
      );
      if (leaving.length) {
        const again = `flui project delete ${args.project} --yes`;
        if (flags['no-wait']) {
          this.log(
            `\n   The project is not deleted yet: its temporary instances are being removed. When they are gone: ${again}\n`,
          );
          return;
        }
        const left = await waitUntilGone(
          new StackCopyClient(client.api),
          id,
          leaving,
        );
        if (left.length) {
          this.log(
            chalk.yellow(
              `\n   The project is not deleted: ${left.map((i) => i.name).join(', ')} ${left.length === 1 ? 'is' : 'are'} not gone. See why with: flui stack instance show ${left[0].id} --project ${args.project}\n   Then: ${again}\n`,
            ),
          );
          this.exit(1);
        }
        await client.remove(id);
      }
    }
    this.log(`\n   Deleted ${chalk.bold(args.project)}\n`);
  }
}
