import { Args, Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import {
  settingsFlags,
  settingsIn,
} from '../../../lib/instance-settings-input';
import { confirmPrompt } from '../../../lib/prompts';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import { filledPlan } from '../../../lib/stack-copy-ask';
import type {
  CopyVersion,
  Instance,
  InstancePlan,
  RealDataPlan,
} from '../../../lib/stack-copy-client';
import {
  answersOf,
  copyFlags,
  endOf,
  noWaitFlag,
  outputFlag,
  versionOf,
  yesFlag,
} from '../../../lib/stack-copy-input';
import { instancePlanLines } from '../../../lib/stack-copy-view';
import {
  type RealDataFlags,
  assertConfirmed,
  choicesIn,
  confirmRealData,
  confirmedBy,
  dataKeysIn,
  databasesIn,
  realDataFlags,
} from '../../../lib/stack-real-data';
import { projectFlag } from '../../../lib/stack-flags';
import { openProject, tellHowItEnds } from '../../../lib/stack-instances';
import { findSavedStack, sharedInputs } from '../../../lib/stack-refs';

/** A commit and a digest are always the same thing; a branch is not. */
const FIXED = new Set<CopyVersion['from']>(['commit', 'artifact']);

const runsThem = (instance: Instance, versions: CopyVersion[]): boolean =>
  instance.state === 'ready' &&
  versions.every(
    (v) =>
      FIXED.has(v.from) &&
      instance.versions.some(
        (i) =>
          i.component === v.component && i.from === v.from && i.ref === v.ref,
      ),
  );

export default class StackInstanceCreate extends Command {
  static readonly description =
    'Make a temporary instance of a stack: a copy in a space of its own, with new passwords and, unless you ask for it with --with-data, without data, that goes away by itself. It shows what is copied, replaced, left empty and refused, asks for the values that are missing, and asks before making it.\n\n' +
    'In CI, use --key with --yes -o json: asked again with the same key it gives the same instance back, and with --update it brings it to the versions given. The command fails when the instance does not get ready.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --component api=branch:feature/checkout --component web=pr:42 --for 24h',
    '<%= config.bin %> <%= command.id %> shop --shared mail=mailpit --plan',
    '<%= config.bin %> <%= command.id %> shop --network listed --allow 198.51.100.7:5432',
    '<%= config.bin %> <%= command.id %> shop --with-data --data-key api.SALT_KEY=reencrypt',
    '<%= config.bin %> <%= command.id %> shop --key checkout-42 --component api=commit:4f1c2e9 --update --value-from-env api.STRIPE_KEY=CI_STRIPE_KEY --yes -o json',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    ...copyFlags,
    for: Flags.string({
      description:
        'How long it lasts, in hours or days: 12h, 3d (default: what the stack says, else three days, or less if the limits say so)',
      exclusive: ['until'],
    }),
    until: Flags.string({
      description: 'When it goes away, as a date and time: 2027-01-31T18:00',
    }),
    key: Flags.string({
      description:
        'A key of your own, such as the id of a CI job. The same key gives the same instance back instead of making another',
    }),
    update: Flags.boolean({
      dependsOn: ['key', 'component'],
      description:
        'When there is an instance for --key already, bring it to the versions given with --component',
    }),
    plan: Flags.boolean({
      default: false,
      description: 'Show what it would be and make nothing',
    }),
    ...settingsFlags,
    ...realDataFlags,
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceCreate);
    const json = flags.output === 'json';
    if (json && !flags.plan && !flags.yes) {
      throw new Error('-o json asks nothing: add --plan or --yes.');
    }
    assertConfirmed(flags);
    const withData = flags['with-data'];
    const data = { dataKeys: dataKeysIn(flags), databases: databasesIn(flags) };
    const answers = answersOf(flags);
    const versions = flags.component?.map(versionOf);
    const settings = settingsIn(flags);
    const expiresAt = endOf(flags, new Date());
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { stacks, copies, project } = opened;
    const all = await stacks.list(project.id);
    const stack = findSavedStack(all, args.stack);
    const input = {
      versions,
      expiresAt,
      originKey: flags.key,
      clusterId: flags.cluster && (await resolveClusterRef(flags.cluster)).id,
      dependencyChoices: (await sharedInputs(stacks, all, flags)).map(
        ({ name, applicationId, address }) => ({
          name,
          applicationId,
          address,
        }),
      ),
      answers,
      ...settings,
    };

    const planned = () =>
      withData
        ? copies.planWithData(project.id, stack.id, { ...input, ...data })
        : copies.plan(project.id, stack.id, input);
    let said = confirmedBy(flags);

    if (!json || flags.plan) {
      const plan = await filledPlan<InstancePlan & { realData?: RealDataPlan }>(
        planned,
        answers,
        (p) =>
          !flags.plan &&
          !flags.yes &&
          process.stdin.isTTY &&
          !p.existingInstanceId,
      );
      if (json) this.log(JSON.stringify(plan, null, 2));
      else this.show(stack.name, plan);
      if (!plan.possible) this.exit(1);
      if (flags.plan) return;
      const agreed = await this.agreed(stack.name, plan.realData, flags);
      if (!agreed) {
        this.log('\n   Nothing was made.\n');
        return;
      }
      said = agreed.said;
    } else if (withData) {
      const { realData }: InstancePlan & { realData?: RealDataPlan } =
        await planned();
      data.databases = choicesIn(realData, data.databases);
    }

    const made = withData
      ? await copies.createWithData(project.id, stack.id, {
          ...input,
          ...data,
          ...said,
        })
      : await copies.create(project.id, stack.id, input);
    const { created } = made;
    const log = (line: string) => {
      if (!json) this.log(line);
    };
    if (!created) {
      log('\n   There was an instance for this key already: it is this.');
      if (flags.update && !runsThem(made, versions)) {
        await copies.change(project.id, made.id, { versions });
        log('   It is brought to the versions given.');
      }
    }
    for (const note of made.notes ?? []) log(`   ${note}`);
    const ok = await tellHowItEnds(
      opened,
      made.id,
      { json, wait: !flags['no-wait'], more: { created } },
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
      (await confirmPrompt(
        `   Make this temporary instance of ${name}?`,
        false,
      ));
    return agrees ? { said } : null;
  }

  private show(name: string, plan: InstancePlan): void {
    for (const line of instancePlanLines(name, plan)) this.log(line);
    this.log('');
  }
}
