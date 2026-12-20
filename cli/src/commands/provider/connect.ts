import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  CredentialField,
  CredentialValues,
  InstallationProviders,
  ProviderDefinition,
  savedCredentials,
} from '../../lib/installation-providers';
import {
  confirmPrompt,
  promptInput,
  promptMaskedInput,
} from '../../lib/prompts';
import { stdinRequested, stdinValue } from '../../lib/stdin-value';

export default class ProviderConnect extends Command {
  static readonly description =
    'Give this installation the key of a cloud provider, so it can create servers, buckets or DNS records there — for example a second provider that holds your backups. The key goes from this computer to the installation, which checks it with the provider before keeping it. It can come from the key saved in this profile with `flui config set <provider>`, from prompts, or from standard input.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> scaleway',
    '<%= config.bin %> <%= command.id %> scaleway --from-profile',
    'printf %s "$HCLOUD_TOKEN" | <%= config.bin %> <%= command.id %> hetzner --stdin',
    'printf %s "$SCW_SECRET_KEY" | <%= config.bin %> <%= command.id %> scaleway --field accessKey=SCW... --stdin',
    '<%= config.bin %> <%= command.id %> hetzner --replace',
  ];

  static readonly args = {
    provider: Args.string({
      description:
        'Provider to connect, as `flui provider list` names it (hetzner, scaleway, ovh, …)',
      required: true,
    }),
  };

  static readonly flags = {
    'from-profile': Flags.boolean({
      description:
        'Use the key saved in this profile with `flui config set <provider>` without asking',
    }),
    field: Flags.string({
      description:
        'A field that is not secret, as key=value (for example accessKey=…). Repeat for several',
      multiple: true,
    }),
    stdin: Flags.boolean({
      description:
        'Read the secret field from standard input instead of prompting',
    }),
    regions: Flags.string({
      description:
        'Comma-separated regions to enable (default: every region the provider offers)',
    }),
    replace: Flags.boolean({
      description: 'Replace the key of a provider that is already connected',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ProviderConnect);
    const config = new ConfigStorage();
    const providers = new InstallationProviders(
      new ApiClient({
        baseUrl: config.getApiUrlOrThrow(),
        apiKey: config.getApiKeyOrThrow(),
      }),
    );
    const provider = args.provider.toLowerCase();

    try {
      const definition = await providers.definition(provider);
      const existing = await providers.configuration(provider);
      if (existing && !flags.replace) {
        this.log(
          `\n  ${definition.displayName} is already connected to this installation (${existing.status}).`,
        );
        this.log(
          chalk.dim(
            `  To give it a new key: flui provider connect ${provider} --replace\n`,
          ),
        );
        return;
      }
      if (!existing && flags.replace) {
        this.error(
          `${definition.displayName} is not connected yet: run this again without --replace.`,
        );
      }

      const values = await this.collect(definition, config, flags);
      const spinner = ora(
        `Checking the key with ${definition.displayName}…`,
      ).start();
      try {
        const result = await providers.connect(definition, values, {
          replace: Boolean(existing),
          regions: flags.regions
            ?.split(',')
            .map((r) => r.trim())
            .filter(Boolean),
        });
        spinner.succeed(
          existing
            ? `${definition.displayName}: key replaced`
            : `${definition.displayName} connected`,
        );
        if (result.enabledRegions?.length) {
          this.log(chalk.dim(`  Regions: ${result.enabledRegions.join(', ')}`));
        }
        this.log('');
      } catch (error) {
        spinner.fail(`${definition.displayName} was not connected`);
        throw error;
      }
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error));
    }
  }

  private async collect(
    definition: ProviderDefinition,
    config: ConfigStorage,
    flags: { 'from-profile': boolean; field?: string[]; stdin: boolean },
  ): Promise<CredentialValues> {
    const fields = definition.credentialFields.fields;
    const saved = savedCredentials(
      config.getCredentials(definition.id),
      config.getToken(definition.id),
      fields,
    );

    if (flags['from-profile']) {
      if (!saved) {
        throw new Error(
          `This profile holds no complete key for ${definition.displayName}. Save one with \`flui config set ${definition.id}\`, or leave out --from-profile.`,
        );
      }
      return saved;
    }

    const given = parseFields(flags.field ?? [], fields);
    const piped = flags.stdin || stdinRequested();

    if (
      saved &&
      !piped &&
      Object.keys(given).length === 0 &&
      process.stdin.isTTY &&
      (await confirmPrompt(
        `Use the ${definition.displayName} key saved in this profile?`,
        true,
      ))
    ) {
      return saved;
    }

    const secrets = fields.filter((f) => f.secret);
    if (piped && secrets.length !== 1) {
      throw new Error(
        `--stdin reads one secret, and ${definition.displayName} has ${secrets.length}. Answer the prompts instead.`,
      );
    }

    if (definition.accessKeyDocumentationUrl && process.stdin.isTTY && !piped) {
      this.log(
        chalk.dim(
          `\n  Where to create the key: ${definition.accessKeyDocumentationUrl}\n`,
        ),
      );
    }

    return this.fillMissing(fields, { ...given }, piped);
  }

  private async fillMissing(
    fields: CredentialField[],
    values: CredentialValues,
    piped: boolean,
  ): Promise<CredentialValues> {
    for (const field of fields) {
      if (values[field.key] !== undefined) continue;
      const value = await answer(field, piped);
      if (value) values[field.key] = value;
    }
    return values;
  }
}

async function answer(
  field: CredentialField,
  piped: boolean,
): Promise<string | undefined> {
  if (field.secret && piped) {
    const value = stdinValue();
    if (!value) throw new Error('Nothing arrived on standard input.');
    return value;
  }
  if (!process.stdin.isTTY) {
    if (!field.required) return undefined;
    throw new Error(
      field.secret
        ? `${field.label} is missing: pipe it with --stdin.`
        : `${field.label} is missing: pass --field ${field.key}=<value>.`,
    );
  }
  const value = field.secret
    ? await promptMaskedInput(labelOf(field))
    : await promptInput({
        message: labelOf(field),
        allowEmpty: !field.required,
      });
  if (value) return value.trim();
  if (field.required) throw new Error(`${field.label} is required.`);
  return undefined;
}

function labelOf(field: CredentialField): string {
  return field.hint ? `${field.label} (${field.hint})` : field.label;
}

function parseFields(
  pairs: string[],
  fields: CredentialField[],
): CredentialValues {
  const values: CredentialValues = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const key = at > 0 ? pair.slice(0, at) : '';
    const field = fields.find((f) => f.key === key);
    if (!field) {
      const known = fields.map((f) => f.key).join(', ');
      throw new Error(`--field ${pair}: the fields are ${known}.`);
    }
    if (field.secret) {
      throw new Error(
        `${field.label} is secret: pipe it with --stdin or answer the prompt, so it stays out of your shell history.`,
      );
    }
    values[key] = pair.slice(at + 1);
  }
  return values;
}
