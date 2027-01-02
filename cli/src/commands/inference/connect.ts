import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ModelAccessClient } from '../../lib/model-access-client';
import { connectionNamed } from '../../lib/model-access-view';
import { readSecret } from '../../lib/secret-input';

export default class InferenceConnect extends Command {
  static readonly description =
    'Connect an account with a model provider, or replace its key. Any provider with an OpenAI-compatible address works. Use a key that can only call models.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "My provider" --url https://models.example.com/v1 --country FR',
    'printf %s "$MODELS_KEY" | <%= config.bin %> <%= command.id %> "My provider" --url https://models.example.com/v1 --stdin',
    '<%= config.bin %> <%= command.id %> my-provider --replace-key',
  ];

  static readonly args = {
    name: Args.string({
      description: 'What to call it, or the one whose key to replace',
      required: true,
    }),
  };

  static readonly flags = {
    url: Flags.string({
      description: 'OpenAI-compatible address, which usually ends with /v1',
      exclusive: ['replace-key'],
    }),
    country: Flags.string({
      description:
        'Country it answers from, as two letters. Flui shows it and does not check it.',
      parse: async (value) => value.toUpperCase(),
    }),
    model: Flags.string({
      description:
        'A model to offer, when the provider does not list them. Repeatable.',
      multiple: true,
      exclusive: ['replace-key'],
    }),
    'replace-key': Flags.boolean({
      description: 'Put another key in the place of the one it has',
      default: false,
    }),
    stdin: Flags.boolean({
      description: 'Read the key from standard input',
      default: false,
    }),
    json: Flags.boolean({ description: 'Output as JSON', default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(InferenceConnect);
    if (!flags.url && !flags['replace-key']) {
      this.error('Pass --url with the address of the provider.');
    }
    const client = ModelAccessClient.fromConfig();
    const existing = flags['replace-key']
      ? connectionNamed(await client.connections(), args.name)
      : null;

    const apiKey = await readSecret({
      label: existing ? `New key of ${existing.label}` : `Key of ${args.name}`,
      fromStdin: true,
    });
    if (!apiKey) this.error('No key was given.');

    const connection = existing
      ? await client.changeConnection(existing.id, {
          apiKey,
          ...(flags.country && { country: flags.country }),
        })
      : await client.connect({
          label: args.name,
          baseUrl: flags.url,
          apiKey,
          ...(flags.country && { country: flags.country }),
          ...(flags.model?.length && { models: flags.model }),
        });

    if (flags.json) {
      this.log(JSON.stringify(connection, null, 2));
      return;
    }
    this.log('');
    if (existing) {
      this.log(chalk.green(`   ${connection.label} has its new key.`));
      this.log(
        chalk.dim(
          '   Applications that use its models get it within a minute.',
        ),
      );
    } else {
      this.log(chalk.green(`   ${connection.label} is connected.`));
      this.log(
        connection.models.length
          ? chalk.dim(
              `   ${connection.models.length} models. Applications call them ${connection.prefix}/<model>.`,
            )
          : chalk.yellow(
              '   It listed no models. Check the address and the key, or name its models with --model.',
            ),
      );
    }
    this.log('');
  }
}
