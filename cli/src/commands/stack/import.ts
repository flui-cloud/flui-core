import * as fs from 'node:fs';
import { Args, Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { confirmPrompt, promptMaskedInput } from '../../lib/prompts';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { StackClient, StackImport as Outcome } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { Values, givenValues, importLines } from '../../lib/stack-import';
import { sharedInputs } from '../../lib/stack-refs';

export default class StackImport extends Command {
  static readonly description =
    'Create the applications of a stack file in a project. It shows what it would create, what is there already and what is missing, and asks before doing it. If one fails, run it again with the same file: only what is missing is created.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop.stack.yaml --plan',
    '<%= config.bin %> <%= command.id %> shop.stack.yaml --project web-team --cluster prod',
    '<%= config.bin %> <%= command.id %> shop.stack.yaml --values values.yaml --yes',
    '<%= config.bin %> <%= command.id %> shop.stack.yaml --shared mail=team-b/mailpit',
  ];
  static readonly args = {
    file: Args.string({ description: 'The stack file', required: true }),
  };
  static readonly flags = {
    project: projectFlag,
    cluster: Flags.string({
      description:
        'Cluster its applications run on, by name or id (default: the only one you have)',
    }),
    plan: Flags.boolean({
      default: false,
      description: 'Show the plan and change nothing',
    }),
    set: Flags.string({
      multiple: true,
      description:
        'Value of a variable the file lists, as component.VARIABLE=value. For a secret use --values: a command stays in the history of your shell',
    }),
    values: Flags.string({
      description:
        'File with the values of the variables: a YAML map by component, then by variable. Do not keep it in the repository',
    }),
    shared: Flags.string({
      multiple: true,
      description:
        'Which application a shared dependency is, as name=application. For another project: name=project/application',
    }),
    'allow-master-placement': Flags.boolean({
      default: false,
      description:
        'Let dedicated-storage components run on the control-plane node, for a cluster with no worker',
    }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Do not ask for confirmation or for missing values',
      default: false,
    }),
    json: Flags.boolean({
      default: false,
      description: 'With --plan or --yes',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackImport);
    if (flags.json && !flags.plan && !flags.yes) {
      throw new Error('--json asks nothing: add --plan or --yes.');
    }
    if (!flags.json) printContextBanner();
    const manifest = fs.readFileSync(args.file, 'utf8');
    const values = givenValues(
      flags.values && fs.readFileSync(flags.values, 'utf8'),
      flags.set,
    );
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const cluster = await resolveClusterRef(flags.cluster);
    const shared = flags.shared?.length
      ? await sharedInputs(client, await client.list(project.id), {
          shared: flags.shared,
        })
      : [];
    const input = {
      manifest,
      clusterId: cluster.id,
      values,
      sharedDependencies: Object.fromEntries(
        shared.map((d) => [d.name, d.applicationId]),
      ),
      allowMasterPlacement: flags['allow-master-placement'],
    };

    if (!flags.plan && flags.yes) {
      this.show(await client.import(project.id, input), flags.json);
      return;
    }
    let plan = await client.import(project.id, { ...input, planOnly: true });
    if (!flags.plan && (await this.askMissing(plan, values))) {
      plan = await client.import(project.id, { ...input, planOnly: true });
    }
    this.show(plan, flags.json);
    if (flags.plan) return;
    const question = `   Import ${plan.name} into ${project.slug}, on ${cluster.name}?`;
    if (!(await confirmPrompt(question, false))) {
      this.log('\n   Nothing changed.\n');
      return;
    }
    this.log('\n   Importing. This can take some minutes.');
    this.show(await client.import(project.id, input), false);
  }

  private show(outcome: Outcome, json: boolean): void {
    if (json) this.log(JSON.stringify(outcome, null, 2));
    else for (const line of importLines(outcome)) this.log(line);
    if (!outcome.ok) this.exit(1);
  }

  /** Whether anything was answered. An empty answer leaves the variable for later. */
  private async askMissing(plan: Outcome, values: Values): Promise<boolean> {
    if (!process.stdin.isTTY) return false;
    let answered = false;
    for (const component of plan.components) {
      if (component.action === 'exists') continue;
      for (const variable of component.missingVariables) {
        const value = await promptMaskedInput(
          `   ${component.name}: ${variable} (Enter to leave it out)`,
        );
        if (!value) continue;
        values[component.name] = {
          ...values[component.name],
          [variable]: value,
        };
        answered = true;
      }
    }
    return answered;
  }
}
