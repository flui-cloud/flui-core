import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  CredentialValues,
  InstallationProviders,
  ProviderDefinition,
  savedCredentials,
} from '../../lib/installation-providers';
import {
  DnsKeyStatus,
  KEY_USES,
  KeyUse,
  ProviderKeys,
  StorageKeyStatus,
  dnsLines,
  keyFields,
  storageLines,
} from '../../lib/provider-keys';
import {
  fillMissing,
  given,
  pipedTogether,
} from '../../lib/credential-answers';
import { guidedAnswers } from '../../lib/guided-answers';
import { confirmPrompt } from '../../lib/prompts';
import { stdinRequested } from '../../lib/stdin-value';

export default class ProviderConnect extends Command {
  static readonly description =
    'Give this installation the key of a cloud provider, so it can create servers, buckets or DNS records there — for example a second provider that holds your backups. The key goes from this computer to the installation, which checks it with the provider before keeping it. It can come from the key saved in this profile with `flui config set <provider>`, from prompts, or from standard input.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> scaleway',
    '<%= config.bin %> <%= command.id %> scaleway --from-profile',
    'printf %s "$HCLOUD_TOKEN" | <%= config.bin %> <%= command.id %> hetzner --stdin',
    'printf %s "$SCW_SECRET_KEY" | <%= config.bin %> <%= command.id %> scaleway --field accessKey=SCW... --stdin',
    '<%= config.bin %> <%= command.id %> hetzner --replace',
    '<%= config.bin %> <%= command.id %> scaleway --for storage',
    '<%= config.bin %> <%= command.id %> hetzner --for dns',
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
    file: Flags.string({
      description:
        'A field read from a file, as key=path (for example privateKey=key.pem). Repeat for several',
      multiple: true,
    }),
    stdin: Flags.boolean({
      description:
        'Read the secret field from standard input instead of prompting. When several fields are still missing, pass them together as a JSON object',
    }),
    regions: Flags.string({
      description:
        'Comma-separated regions to enable (default: every region the provider offers)',
    }),
    for: Flags.string({
      options: [...KEY_USES],
      description:
        'Connect a second key made for one use only, so the key of the whole account is not copied beside your databases (storage) or onto your clusters (dns). Replaces the one connected for that use, if any',
      exclusive: ['from-profile', 'regions', 'replace'],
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
      if (flags.for) {
        await this.connectFor(provider, flags.for as KeyUse, config, flags);
        return;
      }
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
        const remove = definition.credentialFields.guide?.remove;
        if (remove) this.log(chalk.dim(`  To remove access: ${remove}`));
        this.log('');
      } catch (error) {
        spinner.fail(`${definition.displayName} was not connected`);
        throw error;
      }
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error));
    }
  }

  /** The key saved in the profile is the account one, so it is not offered. */
  private async connectFor(
    provider: string,
    use: KeyUse,
    config: ConfigStorage,
    flags: { field?: string[]; file?: string[]; stdin: boolean },
  ): Promise<void> {
    const fields = keyFields(provider, use);
    const values = await fillMissing(
      fields,
      given(flags, fields),
      flags.stdin || stdinRequested(),
    );
    const keys = new ProviderKeys(
      new ApiClient({
        baseUrl: config.getApiUrlOrThrow(),
        apiKey: config.getApiKeyOrThrow(),
      }),
    );
    const spinner = ora(`Trying the key at ${provider}…`).start();
    try {
      const status = await keys.connect(provider, use, values);
      spinner.succeed(`${provider}: key for ${use} connected`);
      const lines =
        use === 'dns'
          ? dnsLines(status as DnsKeyStatus)
          : storageLines({
              ...(status as StorageKeyStatus),
              connected: true,
            });
      this.log(lines.map((l) => `  ${l}`).join('\n'));
      this.log('');
    } catch (error) {
      spinner.fail('The key was not connected');
      throw error;
    }
  }

  private async collect(
    definition: ProviderDefinition,
    config: ConfigStorage,
    flags: {
      'from-profile': boolean;
      field?: string[];
      file?: string[];
      stdin: boolean;
    },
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

    const values = given(flags, fields);
    const piped = flags.stdin || stdinRequested();

    if (
      saved &&
      !piped &&
      Object.keys(values).length === 0 &&
      process.stdin.isTTY &&
      (await confirmPrompt(
        `Use the ${definition.displayName} key saved in this profile?`,
        true,
      ))
    ) {
      return saved;
    }

    const secrets = fields.filter(
      (f) => f.secret && values[f.key] === undefined,
    );
    if (piped && secrets.length > 1) {
      return fillMissing(
        fields,
        { ...values, ...pipedTogether(fields) },
        false,
      );
    }

    const { guide } = definition.credentialFields;
    if (guide && process.stdin.isTTY && !piped) {
      return guidedAnswers(guide, fields, values, (line) => this.log(line));
    }

    if (definition.accessKeyDocumentationUrl && process.stdin.isTTY && !piped) {
      this.log(
        chalk.dim(
          `\n  Where to create the key: ${definition.accessKeyDocumentationUrl}\n`,
        ),
      );
    }

    return fillMissing(fields, values, piped);
  }
}
