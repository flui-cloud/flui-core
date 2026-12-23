import { randomBytes } from 'node:crypto';
import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import { SandboxClient } from '../../lib/sandbox-client';
import { sandboxSettingsLines } from '../../lib/sandbox-settings-view';

export default class SandboxRequests extends Command {
  static readonly description =
    'Where people ask for a trial, and the token that lets a service of yours invite them as they ask';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --url https://example.com/try --new-token',
    '<%= config.bin %> <%= command.id %> --environment',
  ];
  static readonly flags = {
    url: Flags.string({
      description:
        'The page where people ask; a guest who tries to deploy without an invitation is sent there',
    }),
    'new-token': Flags.boolean({
      default: false,
      description:
        'Make a new token, print it once and keep only its fingerprint. The previous one stops working.',
    }),
    environment: Flags.boolean({
      default: false,
      exclusive: ['url', 'new-token'],
      description: 'Use the environment’s page and token again',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SandboxRequests);
    if (!flags.json) printContextBanner();
    const sandbox = SandboxClient.fromConfig();
    const token = flags['new-token']
      ? randomBytes(32).toString('hex')
      : undefined;
    const change = flags.environment
      ? { trialRequestUrl: null, trialRequestToken: null }
      : {
          ...(flags.url === undefined ? {} : { trialRequestUrl: flags.url }),
          ...(token ? { trialRequestToken: token } : {}),
        };
    const settings =
      Object.keys(change).length > 0
        ? await sandbox.updateSettings(change)
        : await sandbox.settings();
    if (flags.json) {
      this.log(
        JSON.stringify(token ? { ...settings, token } : settings, null, 2),
      );
      return;
    }
    this.log('');
    for (const line of sandboxSettingsLines(settings)) this.log(line);
    this.log('');
    if (token) {
      this.log(`   ${chalk.bold('Token')}  ${token}`);
      this.log(
        chalk.dim(
          '   Shown only now: give it to the service that takes the requests, which sends it as a bearer token.',
        ),
      );
      this.log('');
    }
  }
}
