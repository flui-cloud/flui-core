import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmByTypingPrompt } from '../../../lib/prompts';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import { tellHowCloneEnds } from '../../../lib/stack-clones';
import { filledPlan } from '../../../lib/stack-copy-ask';
import type { ClonePlan, RealDataPlan } from '../../../lib/stack-copy-client';
import {
  answersOf,
  copyFlags,
  noWaitFlag,
  outputFlag,
  versionOf,
  yesFlag,
} from '../../../lib/stack-copy-input';
import { clonePlanLines } from '../../../lib/stack-copy-view';
import {
  type RealDataFlags,
  assertConfirmed,
  choicesIn,
  cloneDataFlags,
  confirmRealData,
  confirmedBy,
  dataKeysIn,
  databasesIn,
} from '../../../lib/stack-real-data';
import { projectFlag } from '../../../lib/stack-flags';
import { openProject } from '../../../lib/stack-instances';
import { findSavedStack, sharedInputs } from '../../../lib/stack-refs';

export default class StackClone extends Command {
  static readonly description =
    'Make a permanent copy of a stack: a stack of its own, with new passwords, without data unless you ask for it with --with-data, and with automatic releases and scheduled jobs off. It can go to another project or cluster. It shows what would be made and asks you to type the name of the copy first.\n\n' +
    'For a copy that does not last, use: flui stack instance create. A copy that stopped goes on with flui stack clone retry, or is given up with flui stack clone abandon.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop "Shop staging"',
    '<%= config.bin %> <%= command.id %> shop "Shop staging" --to-project staging --cluster eu-2',
    '<%= config.bin %> <%= command.id %> shop "Shop staging" --component api=branch:develop --values staging.values.yaml --plan',
    '<%= config.bin %> <%= command.id %> shop "Shop staging" --with-data',
    '<%= config.bin %> <%= command.id %> shop "Shop staging" --with-data --data cache=copy',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
    name: Args.string({
      description: 'What the new stack is called',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    'to-project': Flags.string({
      description:
        'Project the copy goes to, by slug, id or name (default: the one of the stack)',
    }),
    ...copyFlags,
    plan: Flags.boolean({
      default: false,
      description: 'Show what it would be and make nothing',
    }),
    ...cloneDataFlags,
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackClone);
    const json = flags.output === 'json';
    if (json && !flags.plan && !flags.yes) {
      throw new Error('-o json asks nothing: add --plan or --yes.');
    }
    assertConfirmed(flags);
    const withData = flags['with-data'];
    const data = { dataKeys: dataKeysIn(flags), databases: databasesIn(flags) };
    const answers = answersOf(flags);
    const versions = flags.component?.map(versionOf);
    if (!json) printContextBanner();
    const { stacks, copies, project } = await openProject(flags.project);
    const all = await stacks.list(project.id);
    const stack = findSavedStack(all, args.stack);
    const target = flags['to-project']
      ? await stacks.project(flags['to-project'])
      : project;
    const cluster = flags.cluster && (await resolveClusterRef(flags.cluster));
    const input = {
      name: args.name.trim(),
      projectId: target.id,
      clusterId: cluster ? cluster.id : undefined,
      versions,
      dependencyChoices: (await sharedInputs(stacks, all, flags)).map(
        ({ name, applicationId, address }) => ({
          name,
          applicationId,
          address,
        }),
      ),
      answers,
    };

    const planned = () =>
      withData
        ? copies.planCloneWithData(project.id, stack.id, { ...input, ...data })
        : copies.clonePlan(project.id, stack.id, input);
    let said = confirmedBy(flags);

    if (!json || flags.plan) {
      const plan = await filledPlan<ClonePlan & { realData?: RealDataPlan }>(
        planned,
        answers,
        () => !flags.plan && !flags.yes && process.stdin.isTTY,
      );
      if (json) this.log(JSON.stringify(plan, null, 2));
      else {
        const on = cluster ? `on ${cluster.name}` : 'on the same cluster';
        const where = `in ${target.slug}, ${on}`;
        this.show(clonePlanLines(stack.name, input.name, where, plan));
      }
      if (!plan.possible) this.exit(1);
      if (flags.plan) return;
      const agreed = await this.agreed(input.name, plan.realData, flags);
      if (!agreed) {
        this.log('\n   Nothing was made.\n');
        return;
      }
      said = agreed.said;
    } else if (withData) {
      const { realData }: ClonePlan & { realData?: RealDataPlan } =
        await planned();
      data.databases = choicesIn(realData, data.databases);
    }

    const { stackId, projectId } = withData
      ? await copies.cloneWithData(project.id, stack.id, {
          ...input,
          ...data,
          ...said,
        })
      : await copies.clone(project.id, stack.id, input);
    const ok = await tellHowCloneEnds(
      copies,
      { id: projectId, slug: target.slug },
      stackId,
      { json, wait: !flags['no-wait'] },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }

  /** What was said of the data. Null when the copy is not wanted after all. */
  private async agreed(
    name: string,
    realData: RealDataPlan | undefined,
    flags: RealDataFlags,
  ): Promise<{ said: ReturnType<typeof confirmedBy> } | null> {
    const said = realData
      ? await confirmRealData(realData, flags)
      : confirmedBy(flags);
    if (flags['with-data'] && !said) return null;
    const agrees =
      flags.yes ||
      (await confirmByTypingPrompt(
        `   It stays until you delete it. To make it, type ${chalk.bold(name)}`,
        name,
      ));
    return agrees ? { said } : null;
  }

  private show(lines: string[]): void {
    for (const line of lines) this.log(line);
    this.log('');
  }
}
