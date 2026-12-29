import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import {
  CliAppService,
  DeleteTarget,
  RemovalPreview,
} from '../../lib/services/cli-app.service';
import {
  ImpactTone,
  removalImpact,
  removalServices,
} from '../../lib/removal-impact';
import { SeveralAppsError } from '../../lib/app-by-name';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { confirmByTypingPrompt } from '../../lib/prompts';

const POLL_INTERVAL_MS = 5000;
const MAX_WAIT_MS = 300_000; // 5 min

export default class AppDelete extends Command {
  static readonly description =
    'Delete an application and remove all its resources from the cluster. ' +
    'Works for both catalog installs and source-deploy (flui.yaml) apps. ' +
    'System-protected apps require --force.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> uptime-kuma',
    '<%= config.bin %> <%= command.id %> uptime-kuma --force',
    '<%= config.bin %> <%= command.id %> uptime-kuma --no-wait',
  ];

  static readonly args = {
    name: Args.string({
      description: 'Application name or slug',
      required: true,
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster name or ID (default: auto-detect when only one cluster exists)',
    }),
    force: Flags.boolean({
      char: 'f',
      description: 'Skip confirmation prompt',
      default: false,
    }),
    'no-wait': Flags.boolean({
      description: 'Return immediately after queuing the uninstall',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppDelete);
    const spinner = ora(`Looking up "${args.name}"…`).start();

    let service: CliAppService;
    try {
      const { id: clusterId } = await resolveClusterRef(flags.cluster);
      service = await CliAppService.create(clusterId);
    } catch (error: any) {
      spinner.fail('Setup failed');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }

    let target: Awaited<ReturnType<CliAppService['resolveDeleteTarget']>>;
    try {
      target = await service.resolveDeleteTarget(args.name);
    } catch (error: any) {
      spinner.fail(
        error instanceof SeveralAppsError
          ? 'More than one app has this name'
          : 'App not found',
      );
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }

    const isCatalog = target.kind === 'composed';
    let isSystemProtected = false;
    if (!isCatalog && target.appId) {
      const detail = await service.getAppDetail(target.appId);
      isSystemProtected = detail.systemProtected === true;
    }
    spinner.stop();

    if (isSystemProtected && !flags.force) {
      console.log(
        chalk.red(`\n  "${target.name}" is a system-protected application.\n`),
      );
      console.log(chalk.yellow('  Re-run with --force to delete it anyway.\n'));
      this.exit(1);
    }

    const preview = await this.loadPreview(service, target);

    const proceed = await this.confirmDeletion(
      target,
      isCatalog,
      isSystemProtected,
      flags.force,
      preview,
    );
    if (!proceed) return;

    const queueSpinner = ora(
      isCatalog ? 'Queuing uninstall…' : 'Queuing delete…',
    ).start();
    try {
      if (isCatalog) {
        await service.uninstall(
          target.catalogInstallId,
          removalServices(preview),
        );
      } else {
        await service.deleteApp(target.appId, removalServices(preview));
      }
      queueSpinner.succeed(isCatalog ? 'Uninstall queued' : 'Delete queued');
      console.log('');
    } catch (error: any) {
      queueSpinner.fail(
        isCatalog ? 'Failed to queue uninstall' : 'Failed to queue delete',
      );
      const msg = error.response?.data?.message ?? error.message;
      console.log(chalk.red(`\n  Error: ${msg}\n`));
      this.exit(1);
    }

    if (flags['no-wait'] || !isCatalog) {
      console.log(
        chalk.dim('  Use `flui app list` to verify the app is removed.\n'),
      );
      return;
    }

    await this.waitForUninstall(service, target.catalogInstallId, target.name);
  }

  /**
   * The volumes this removal takes with it, read from the API so the CLI, the
   * dashboard and the MCP tool all say the same number.
   */
  private async loadPreview(
    service: CliAppService,
    target: DeleteTarget,
  ): Promise<RemovalPreview | null> {
    if (!target.previewApplicationId) return null;
    const spinner = ora('Checking what this removes…').start();
    try {
      const preview = await service.getRemovalPreview(
        target.previewApplicationId,
      );
      spinner.stop();
      return preview;
    } catch {
      spinner.stop();
      return null;
    }
  }

  private printDataImpact(preview: RemovalPreview | null): void {
    const print: Record<ImpactTone, (text: string) => string> = {
      danger: (text) => chalk.red(`  ${text}`),
      warning: (text) => chalk.yellow(`  ${text}`),
      quiet: (text) => chalk.dim(`  ${text}`),
      item: (text) => `    ${text}`,
    };
    for (const { tone, text } of removalImpact(preview)) {
      console.log(print[tone](text));
    }
    console.log('');
  }

  private async confirmDeletion(
    target: DeleteTarget,
    isCatalog: boolean,
    isSystemProtected: boolean,
    force: boolean,
    preview: RemovalPreview | null,
  ): Promise<boolean> {
    console.log(
      chalk.red(`\n  ${isCatalog ? 'UNINSTALL' : 'DELETE'} Application\n`),
    );
    console.log(`  ${chalk.bold('Name:')}   ${target.name}`);
    console.log(`  ${chalk.bold('Slug:')}   ${target.slug}`);
    console.log(
      `  ${chalk.bold('Kind:')}   ${isCatalog ? 'catalog' : 'source-deploy'}${isSystemProtected ? chalk.yellow(' (system-protected)') : ''}`,
    );
    console.log(`  ${chalk.bold('Status:')} ${target.status}`);
    if (preview && preview.applications.length > 1) {
      console.log(
        `  ${chalk.bold('Parts:')}  ${preview.applications.map((a) => a.name).join(', ')}`,
      );
    }
    console.log('');
    this.printDataImpact(preview);

    if (force) return true;

    console.log(
      chalk.yellow(
        `  To confirm, type the app name exactly: ${chalk.bold(target.name)}`,
      ),
    );
    const confirmed = await confirmByTypingPrompt(
      chalk.yellow('  App name'),
      target.name,
    );
    if (!confirmed) {
      console.log(chalk.green('\n  Deletion cancelled (name did not match)\n'));
    }
    return confirmed;
  }

  private async waitForUninstall(
    service: CliAppService,
    catalogInstallId: string,
    appName: string,
  ): Promise<void> {
    console.log(
      chalk.dim(
        `  Waiting for uninstall to complete (up to ${MAX_WAIT_MS / 60000} min)…`,
      ),
    );
    const waitSpinner = ora(`Uninstalling ${appName}…`).start();
    const started = Date.now();

    while (Date.now() - started < MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const done = await this.pollUninstall(
        service,
        catalogInstallId,
        appName,
        waitSpinner,
      );
      if (done) return;
    }

    waitSpinner.warn('Timed out waiting for uninstall');
    console.log(chalk.yellow(`\n  Uninstall is still running. Check with:`));
    console.log(chalk.dim(`    flui app list\n`));
  }

  private async pollUninstall(
    service: CliAppService,
    catalogInstallId: string,
    appName: string,
    waitSpinner: ReturnType<typeof ora>,
  ): Promise<boolean> {
    try {
      const current = await service.getInstallStatus(catalogInstallId);
      if (current.status === 'UNINSTALLED') {
        waitSpinner.succeed(
          chalk.green(`"${appName}" uninstalled successfully`),
        );
        console.log('');
        console.log(
          chalk.dim('  The app is gone, with everything listed above.\n'),
        );
        return true;
      }
      if (current.status === 'FAILED') {
        waitSpinner.fail('Uninstall failed');
        const msg = current.errorMessage ?? 'Unknown error';
        console.log(chalk.red(`\n  Error: ${msg}\n`));
        this.exit(1);
      }
      waitSpinner.text = `Uninstalling ${appName}… (${current.status.toLowerCase()})`;
    } catch (error: any) {
      // The install row is gone once the uninstall has finished.
      if ((error?.statusCode ?? error?.response?.status) === 404) {
        waitSpinner.succeed(
          chalk.green(`"${appName}" uninstalled successfully`),
        );
        console.log('');
        return true;
      }
    }
    return false;
  }
}
