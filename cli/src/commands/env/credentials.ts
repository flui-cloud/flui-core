import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora, { Ora } from 'ora';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import { printContextBanner } from '../../lib/context-banner';
import { fluiCommand } from '../../lib/flui-command';
import { systemHostsOf } from '../../lib/domain-install';
import { CliControlClusterService } from '../../services/cli-control-cluster.service';
import { EncryptionService } from 'src/modules/shared/encryption/services/encryption.service';
import { EncryptionKeyUnavailableError } from 'src/modules/shared/encryption/platform-cipher';
import { ClusterStatus } from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  identityConsoleHint,
  identityConsoleHintLine,
} from '../../lib/identity-console';

interface PasswordStateView {
  state: 'initial' | 'changed' | 'unknown';
  reason?: string;
}

async function bootstrapPasswordState(): Promise<PasswordStateView> {
  try {
    const cfg = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: cfg.getApiUrlOrThrow(),
      apiKey: cfg.getApiKeyOrThrow(),
    });
    return await api.get<PasswordStateView>('/auth/bootstrap-admin/password', {
      timeoutMs: 10_000,
    });
  } catch (err) {
    return {
      state: 'unknown',
      reason: `the installation did not answer: ${(err as Error).message}`,
    };
  }
}

export default class EnvCredentials extends Command {
  static readonly description =
    'Show how to sign in to your Flui environment: the web/API endpoints, the ' +
    'bootstrap admin login, and (in OIDC mode) the Zitadel identity provider. ' +
    'Secrets, the first administrator password included, are hidden by default: ' +
    'pass --show-secrets to print them, or --admin-password for that password alone. ' +
    'Once the administrator has changed it, the first password is not shown. ' +
    'Internal services (Postgres, Redis, Grafana, …) are reached via `flui dev tunnel` / ' +
    '`flui db tunnel`; for local development use `flui dev creds`.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --format json',
    '<%= config.bin %> <%= command.id %> --show-secrets',
    '<%= config.bin %> <%= command.id %> --admin-password',
  ];

  static readonly flags = {
    format: Flags.string({
      description: 'Output format (text or json)',
      options: ['text', 'json'],
      default: 'text',
    }),
    'show-secrets': Flags.boolean({
      description:
        'Print secret values in plaintext. Off by default — use `flui dev creds` to write secrets to .env.local instead.',
      default: false,
    }),
    'admin-password': Flags.boolean({
      description:
        'Print only the first administrator password, while it still signs in',
      default: false,
      exclusive: ['format', 'show-secrets'],
    }),
  };

  private printAdminPasswordOnly(
    password: string,
    state: PasswordStateView,
  ): void {
    if (!password) {
      process.stderr.write(
        'The first administrator password is not on record.\n',
      );
      this.exit(1);
    }
    if (state.state === 'changed') {
      process.stderr.write(
        'The administrator changed the first password: it no longer signs in.\n',
      );
      this.exit(1);
    }
    if (state.state === 'unknown') {
      process.stderr.write(
        `Flui could not tell whether this password was changed since (${state.reason ?? 'no answer'}).\n`,
      );
    }
    process.stdout.write(`${password}\n`);
  }

  private redact(value: string, show: boolean): string {
    if (!value) return '(not available)';
    return show ? value : '(hidden — pass --show-secrets to reveal)';
  }

  private tryDecrypt(svc: EncryptionService, value?: string): string {
    if (!value) return '';
    try {
      return svc.decrypt(value);
    } catch (error) {
      if (error instanceof EncryptionKeyUnavailableError) throw error;
      return '';
    }
  }

  private resolveZitadel(
    clusterMeta: any,
    encryptionService: EncryptionService,
    authHost: string,
  ): {
    domain: string;
    adminTempPassword: string;
  } | null {
    if (clusterMeta?.authMode !== 'oidc') return null;
    const domain = authHost;
    return {
      domain,
      adminTempPassword: this.tryDecrypt(
        encryptionService,
        clusterMeta?.zitadelAdminTempPasswordEncrypted,
      ),
    };
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvCredentials);
    const only = flags['admin-password'];
    if (!only) printContextBanner();
    const spinner = only ? null : ora('Fetching credentials...').start();

    try {
      const app = await getNestApp();
      const controlService = app.get(CliControlClusterService);
      const encryptionService = app.get(EncryptionService);

      const cluster = await controlService.getControlCluster();
      if (!usableCluster(cluster, spinner)) return;

      const endpoints = await controlService.getObservabilityEndpoints(
        cluster.id,
      );
      const web = endpoints.fluiWeb || 'N/A';
      const api = endpoints.fluiApi || 'N/A';

      const clusterMeta = cluster.metadata as any;
      const hosts = systemHostsOf(cluster);

      const adminEmail = clusterMeta?.adminEmail || 'admin@flui.cloud';
      const adminPasswordRaw = this.tryDecrypt(
        encryptionService,
        clusterMeta?.adminPasswordEncrypted,
      );

      const zitadelRaw = this.resolveZitadel(
        clusterMeta,
        encryptionService,
        hosts.auth,
      );

      const show = flags['show-secrets'];
      const passwordState = adminPasswordRaw
        ? await bootstrapPasswordState()
        : { state: 'unknown' as const, reason: 'Not on record' };

      if (only) {
        this.printAdminPasswordOnly(adminPasswordRaw, passwordState);
        return;
      }
      const adminPassword =
        passwordState.state === 'changed'
          ? ''
          : this.redact(adminPasswordRaw, show);
      const zitadel = zitadelRaw
        ? {
            domain: zitadelRaw.domain,
            adminUsername: `flui-admin@zitadel.${zitadelRaw.domain}`,
            adminPassword: zitadelRaw.adminTempPassword
              ? this.redact(zitadelRaw.adminTempPassword, show)
              : '',
            audience: clusterMeta?.zitadelAudience || '',
          }
        : null;

      if (flags.format === 'json') {
        const output = {
          cluster: {
            id: cluster.id,
            name: cluster.name,
            status: cluster.status,
            masterIp: cluster.masterIpAddress,
          },
          endpoints: { fluiWeb: web, fluiApi: api },
          login: {
            admin: {
              email: adminEmail,
              password: adminPassword || '(not available)',
              passwordState: passwordState.state,
              ...(passwordState.reason
                ? { passwordStateReason: passwordState.reason }
                : {}),
              note: 'Bootstrap credentials — change after first login',
            },
            ...(zitadel && {
              zitadel: {
                console: identityConsoleHint(zitadel.domain),
                issuer: `https://${zitadel.domain}`,
                audience: zitadel.audience || '(configure after first setup)',
                adminUsername: zitadel.adminUsername,
                adminPassword: zitadel.adminPassword || '(not available)',
              },
            }),
          },
        };
        console.log(JSON.stringify(output, null, 2));
        return;
      }

      this.displayTextOutput(
        { web, api },
        { email: adminEmail, password: adminPassword, state: passwordState },
        zitadel,
      );
    } catch (error) {
      spinner?.fail('Error retrieving credentials');
      console.error(chalk.red(`\n❌ ${(error as Error).message}\n`));
      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }

  private displayTextOutput(
    endpoints: { web: string; api: string },
    admin: { email: string; password: string; state: PasswordStateView },
    zitadel: {
      domain: string;
      adminUsername: string;
      adminPassword: string;
      audience: string;
    } | null,
  ): void {
    console.log(chalk.cyan('\n📋 Control Cluster Credentials'));
    console.log(chalk.cyan('━'.repeat(50)));

    console.log(chalk.cyan('\n🌐 Endpoints:\n'));
    console.log(`   ${chalk.bold('Flui Web:')}  ${endpoints.web}`);
    console.log(`   ${chalk.bold('Flui API:')}  ${endpoints.api}`);

    console.log(chalk.cyan('\n🔑 Login:\n'));
    console.log(`   ${chalk.bold('Flui Admin:')}`);
    console.log(`     ${chalk.dim('Email:')}    ${admin.email}`);
    if (admin.state.state === 'changed') {
      console.log(
        `     ${chalk.dim('Password:')} ${chalk.dim('changed by the administrator: the first password no longer signs in')}`,
      );
    } else if (admin.password) {
      console.log(
        `     ${chalk.dim('Password:')} ${chalk.yellow(admin.password)}`,
      );
      const unknown = `⚠️  Flui could not tell whether it was changed since (${admin.state.reason ?? 'no answer'})`;
      console.log(
        admin.state.state === 'initial'
          ? `     ${chalk.red('⚠️  First password, still valid — change it after signing in')}`
          : `     ${chalk.yellow(unknown)}`,
      );
    } else {
      console.log(
        `     ${chalk.dim('Password:')} ${chalk.dim('(not available)')}`,
      );
    }

    if (zitadel) {
      console.log(`\n   ${chalk.bold('Zitadel (Identity Provider):')}`);
      console.log(
        `     ${chalk.dim('Console:')}        ${identityConsoleHintLine()}`,
      );
      console.log(
        `     ${chalk.dim('Admin Username:')} ${zitadel.adminUsername}`,
      );
      console.log(
        `     ${chalk.dim('Admin Password:')} ${chalk.yellow(zitadel.adminPassword || 'N/A')}`,
      );
      console.log(
        `     ${chalk.dim('Masterkey:')}      ${chalk.dim('kept by Flui and carried by the platform backup')}`,
      );
      console.log(
        `     ${chalk.dim('Audience (API):')} ${chalk.dim(zitadel.audience || '(set after the identity provider bootstrap)')}`,
      );
      console.log(`     ${chalk.red('⚠️  Sensitive — IdP root admin')}`);
    }

    console.log(); // Empty line at the end
  }
}

function usableCluster(
  cluster: Awaited<ReturnType<CliControlClusterService['getControlCluster']>>,
  spinner: Ora | null,
): cluster is NonNullable<typeof cluster> {
  if (!cluster) {
    spinner?.fail('No control cluster found');
    console.log(chalk.yellow('\n⚠️  No control cluster exists.\n'));
    console.log(chalk.dim('Create one with:'));
    console.log(`   ${chalk.cyan(fluiCommand('env create'))}\n`);
    return false;
  }
  if (cluster.status !== ClusterStatus.READY) {
    spinner?.fail(`Cluster is not ready (status: ${cluster.status})`);
    console.log(
      chalk.yellow(
        '\n⚠️  Cluster must be in READY status to retrieve credentials.\n',
      ),
    );
    return false;
  }
  spinner?.succeed('Cluster found');
  if (!cluster.masterIpAddress) {
    spinner?.fail('Master IP address not available');
    return false;
  }
  return true;
}
