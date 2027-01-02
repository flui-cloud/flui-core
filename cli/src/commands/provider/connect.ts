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
  KEY_USES,
  KeyUse,
  ProviderKeys,
  dnsLines,
  storageLines,
} from '../../lib/provider-keys';
import {
  ProviderModels,
  aboutModels,
  modelsKeyField,
  modelsLines,
} from '../../lib/provider-models';
import {
  AnswerFlags,
  canAsk,
  collectAnswers,
} from '../../lib/collected-answers';
import { askStorageKey } from '../../lib/storage-key-form';
import { confirmPrompt } from '../../lib/prompts';

interface KeyToTry {
  name: string;
  connect: (say: (text: string) => void) => Promise<string[]>;
}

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
    '<%= config.bin %> <%= command.id %> aws --for storage --region eu-central-1',
    '<%= config.bin %> <%= command.id %> hetzner --for dns',
    '<%= config.bin %> <%= command.id %> aws --for dns',
    '<%= config.bin %> <%= command.id %> hetzner --for models',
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
        'Connect a second key made for one use only, so the key of the whole account is not copied beside your databases (storage) or onto your clusters (dns). Replaces the one connected for that use, if any. With models, connects the AI models the provider hosts, paid by use',
      exclusive: ['from-profile', 'regions', 'replace'],
    }),
    region: Flags.string({
      description:
        'With --for storage: where backups are kept (asked, with the prices, when left out)',
      dependsOn: ['for'],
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
    flags: AnswerFlags & { region?: string },
  ): Promise<void> {
    const api = new ApiClient({
      baseUrl: config.getApiUrlOrThrow(),
      apiKey: config.getApiKeyOrThrow(),
    });
    const keys = new ProviderKeys(api);
    const say = (line: string) => this.log(line);
    const { name, connect } = await {
      dns: () => this.dnsKey(keys, provider, flags, say),
      storage: () => this.storageKey(keys, provider, flags, say),
      models: () => this.modelsKey(new ProviderModels(api), provider, flags),
    }[use]();
    const spinner = ora(`Trying the key at ${name}…`).start();
    try {
      const lines = await connect((text) => {
        spinner.text = text;
      });
      spinner.succeed(`${name}: key for ${use} connected`);
      this.log(lines.map((l) => `  ${l}`).join('\n'));
      this.log('');
    } catch (error) {
      spinner.fail('The key was not connected');
      throw error;
    }
  }

  private async storageKey(
    keys: ProviderKeys,
    provider: string,
    flags: AnswerFlags & { region?: string },
    say: (line: string) => void,
  ): Promise<KeyToTry> {
    const form = await keys.storageForm(provider);
    const input = await askStorageKey(form, flags, say);
    return {
      name: form.name,
      connect: async (say) =>
        storageLines(
          await keys.connectNewStorageKey({ ...form, provider }, input, () =>
            say(
              `${form.name} has not accepted the key yet. A new key can take up to ${Math.ceil((form.settlesInSeconds ?? 0) / 60)} minutes there; if it is not new, stop and check it…`,
            ),
          ),
        ),
    };
  }

  private async modelsKey(
    models: ProviderModels,
    provider: string,
    flags: AnswerFlags,
  ): Promise<KeyToTry> {
    const offer = await models.offer(provider);
    this.log(`\n  ${aboutModels(offer)}${offer.beta ? ' (beta)' : ''}`);
    const { apiKey } = await collectAnswers(
      { fields: [modelsKeyField(offer)], guide: offer.guide },
      flags,
      (line) => this.log(line),
    );
    return {
      name: offer.name,
      connect: async () => modelsLines(await models.connect(provider, apiKey)),
    };
  }

  private async dnsKey(
    keys: ProviderKeys,
    provider: string,
    flags: AnswerFlags,
    say: (line: string) => void,
  ): Promise<KeyToTry> {
    const form = await keys.dnsForm(provider);
    const values = await collectAnswers(form, flags, say);
    return {
      name: form.beta ? `${form.name} (beta)` : form.name,
      connect: async () => dnsLines(await keys.connectDns(provider, values)),
    };
  }

  private async collect(
    definition: ProviderDefinition,
    config: ConfigStorage,
    flags: AnswerFlags & { 'from-profile': boolean },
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

    const nothingGiven = !flags.field?.length && !flags.file?.length;
    if (
      saved &&
      nothingGiven &&
      canAsk(flags) &&
      (await confirmPrompt(
        `Use the ${definition.displayName} key saved in this profile?`,
        true,
      ))
    ) {
      return saved;
    }

    return collectAnswers(
      {
        fields,
        guide: definition.credentialFields.guide,
        documentationUrl: definition.accessKeyDocumentationUrl,
      },
      flags,
      (line) => this.log(line),
    );
  }
}
