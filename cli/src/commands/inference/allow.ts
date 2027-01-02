import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ModelAccess, ModelAccessClient } from '../../lib/model-access-client';
import { accessLines } from '../../lib/model-access-view';
import { resolveMainApp } from '../../lib/resolve-app';
import { resolveClusterRef } from '../../lib/resolve-cluster';

const EVERY_MS = 4_000;
const WAIT_MS = 15 * 60_000;

export default class InferenceAllow extends Command {
  static readonly description =
    'Let an application use models, through an address and a key of its own that work with those models only. Flui writes them into its variables. Running it again changes what the application may use and keeps its key.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop --model my-provider/large',
    '<%= config.bin %> <%= command.id %> shop --model ollama-x1y2z3/qwen3 --model my-provider/large',
    '<%= config.bin %> <%= command.id %> shop --model my-provider/large --tokens-per-month 2000000 --requests-per-minute 60',
    '<%= config.bin %> <%= command.id %> shop --new-key',
    '<%= config.bin %> <%= command.id %> activepieces --model my-provider/large --show-key',
  ];

  static readonly args = {
    app: Args.string({ description: 'Application name or ID', required: true }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: wherever the application is)',
    }),
    model: Flags.string({
      char: 'm',
      description:
        'A model it may use, as `flui inference models` names it. Repeatable. The first is the one it is told to use.',
      multiple: true,
      exclusive: ['new-key'],
    }),
    'tokens-per-month': Flags.integer({
      description:
        'Tokens it may use in a calendar month, questions and answers together. Left out, the limit stays as it is.',
      min: 1000,
    }),
    'requests-per-minute': Flags.integer({
      description:
        'Requests it may make in a minute. Left out, the limit stays as it is.',
      min: 1,
    }),
    'no-limits': Flags.boolean({
      description: 'Remove the limits it has',
      default: false,
      exclusive: ['tokens-per-month', 'requests-per-minute', 'new-key'],
    }),
    'address-variable': Flags.string({
      description:
        'Variable for the address (default: the one a catalog application reads, or OPENAI_BASE_URL)',
    }),
    'key-variable': Flags.string({
      description:
        'Variable for the key (default: the one a catalog application reads, or OPENAI_API_KEY)',
    }),
    'model-variable': Flags.string({
      description:
        'Variable for the first model (default: the one a catalog application reads, or OPENAI_MODEL)',
    }),
    'allow-master': Flags.boolean({
      description:
        'Let the model gateway run on the server that runs Flui, when the cluster has no other',
      default: false,
    }),
    'new-key': Flags.boolean({
      description: 'Replace its key. The one it has stops working.',
      default: false,
    }),
    'show-key': Flags.boolean({
      description:
        'Give it a new key and print it with the address, this once. For an application that is told its models in its own pages.',
      default: false,
    }),
    wait: Flags.boolean({
      description: 'Wait until the models can be used',
      default: true,
      allowNo: true,
    }),
    json: Flags.boolean({ description: 'Output as JSON', default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(InferenceAllow);
    if (!flags.model?.length && !flags['new-key'] && !flags['show-key']) {
      this.error(
        'Pass --model with a model it may use. `flui inference models` lists them.',
      );
    }
    const cluster = flags.cluster
      ? (await resolveClusterRef(flags.cluster)).id
      : undefined;
    const app = await resolveMainApp(args.app, cluster);
    const client = ModelAccessClient.fromConfig();

    let renewed = flags.model?.length
      ? undefined
      : await client.newKey(app.id, flags['show-key']);
    let access: ModelAccess =
      renewed ??
      (await client.give(app.id, {
        models: flags.model,
        tokensPerMonth: flags['no-limits'] ? null : flags['tokens-per-month'],
        requestsPerMinute: flags['no-limits']
          ? null
          : flags['requests-per-minute'],
        allowOnControlServer: flags['allow-master'] || undefined,
        variables: {
          address: flags['address-variable'],
          key: flags['key-variable'],
          model: flags['model-variable'],
        },
      }));
    if (flags.wait && access.state === 'waiting') {
      if (!flags.json) {
        this.log(
          chalk.dim(
            '\n   Getting the model gateway ready. The first time on a cluster this takes a few minutes.',
          ),
        );
      }
      access = await this.follow(client, app.id, access);
    }
    if (flags['show-key'] && !renewed && access.state === 'ready') {
      renewed = await client.newKey(app.id, true);
      access = renewed;
    }

    if (flags.json) {
      this.log(
        JSON.stringify(
          { ...access, address: renewed?.address, key: renewed?.key },
          null,
          2,
        ),
      );
    } else {
      this.log('');
      this.log(this.headline(app.name, access));
      for (const line of accessLines(access)) this.log(chalk.dim(`   ${line}`));
      if (renewed?.key) {
        if (renewed.address) this.log(`   Address  ${renewed.address}`);
        this.log(`   Key      ${renewed.key}`);
        this.log(chalk.dim('   Copy it now: it is not shown again.'));
      } else if (access.setIn) {
        this.log(
          `   See them with: flui inference allow ${app.name} --show-key`,
        );
      }
      if (access.state === 'ready') {
        this.log(`   Restart it to use them: flui app restart ${app.name}`);
      }
      this.log('');
    }
    if (access.state === 'failed') this.exit(1);
  }

  private headline(name: string, access: ModelAccess): string {
    if (access.state === 'ready') {
      return chalk.green(`   "${name}" can use its models.`);
    }
    return access.state === 'failed'
      ? chalk.red(`   "${name}" cannot use its models.`)
      : chalk.yellow(
          `   "${name}" gets its models once the gateway is ready. Flui goes on by itself.`,
        );
  }

  private async follow(
    client: ModelAccessClient,
    appId: string,
    started: ModelAccess,
  ): Promise<ModelAccess> {
    const until = Date.now() + WAIT_MS;
    let now = started;
    while (now.state === 'waiting' && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
      now = await client.of(appId);
    }
    return now;
  }
}
