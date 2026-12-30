import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import {
  LIMITS,
  askedLimits,
  installationLimitLines,
  nextLimits,
  projectLimitLines,
  resetKeys,
} from '../../../lib/instance-limits';
import { StackClient } from '../../../lib/stack-client';
import { StackCopyClient } from '../../../lib/stack-copy-client';
import { outputFlag } from '../../../lib/stack-copy-input';

const RESETTABLE = [
  ...LIMITS.map((l) => l.flag),
  'disk-must-hold',
  'open-addresses',
];

export default class StackInstanceLimits extends Command {
  static readonly description =
    'How many temporary instances there may be, how much each may use and how long it may last: here, or in one project with --project. Without other flags it shows them, with their defaults and what they can be set to. A project can only be set lower than the installation. For administrators.\n\n' +
    'A change counts for the instances asked for from then on; extending one follows the new limits too.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --per-stack 5 --memory 16GiB --max-life 7d',
    '<%= config.bin %> <%= command.id %> --project web-team --per-project 2',
    '<%= config.bin %> <%= command.id %> --sleep-after 8h',
    '<%= config.bin %> <%= command.id %> --project web-team --reset per-project',
  ];
  static readonly flags = {
    project: Flags.string({
      description:
        'Project slug, id or name. Without it, the limits of the whole installation',
    }),
    'per-stack': Flags.string({ description: 'Instances of one stack' }),
    'per-project': Flags.string({ description: 'Instances of one project' }),
    'per-installation': Flags.string({
      description: 'Instances in this installation',
      exclusive: ['project'],
    }),
    cpu: Flags.string({
      description: 'The most CPU one instance may use: 4, 0.5 or 500m',
    }),
    memory: Flags.string({
      description: 'The most memory one instance may use: 8GiB, 512MiB',
    }),
    storage: Flags.string({
      description: 'The sizes its volumes ask for, together: 20GiB',
    }),
    'max-life': Flags.string({
      description: 'How long one may live, extensions included: 14d, 36h',
    }),
    'sleep-after': Flags.string({
      description:
        'Put an instance to sleep after this long without a visit to its addresses: 8h, 2d. It is off unless set, and counts for the instances there are too',
    }),
    'disk-must-hold': Flags.boolean({
      allowNo: true,
      description:
        'Make instances only on clusters where Flui can stop their volumes at --storage. The size of a volume is what it asks for, not what can be written',
    }),
    'open-addresses': Flags.boolean({
      allowNo: true,
      description:
        'Whoever makes an instance may ask for one whose addresses anybody can open, without a sign-in. Off unless set, and a project can only turn it off. Those there are stay open until their end',
    }),
    reset: Flags.string({
      multiple: true,
      options: RESETTABLE,
      description:
        'Bring a limit back to its default, or make the project follow the installation again',
    }),
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(StackInstanceLimits);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const stacks = StackClient.fromConfig();
    const copies = StackCopyClient.of(stacks);
    const project = flags.project && (await stacks.project(flags.project));
    const settings = await copies.settings();
    const asked = askedLimits(flags, settings);
    const reset = resetKeys(flags.reset);
    const changes = Object.keys(asked).length > 0 || reset.length > 0;

    if (project) {
      let own = await copies.projectLimits(project.id);
      if (changes) {
        const next = nextLimits(own ?? {}, asked, reset);
        own = await copies.setProjectLimits(
          project.id,
          Object.keys(next).length ? next : null,
        );
      }
      if (json) {
        this.log(
          JSON.stringify(
            { projectId: project.id, project: own, installation: settings },
            null,
            2,
          ),
        );
        return;
      }
      this.log(`\n   ${chalk.bold(project.name)}\n`);
      for (const line of projectLimitLines(own, settings)) this.log(line);
      this.log('');
      return;
    }

    const now = changes
      ? await copies.setSettings(
          nextLimits(settings, asked, reset, settings.defaults),
        )
      : settings;
    if (json) {
      this.log(JSON.stringify(now, null, 2));
      return;
    }
    this.log('');
    for (const line of installationLimitLines(now)) this.log(line);
    this.log('');
  }
}
