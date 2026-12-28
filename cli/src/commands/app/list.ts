import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import {
  CliAppService,
  AppGroup,
  AppSummary,
} from '../../lib/services/cli-app.service';
import { supersededLines } from '../../lib/superseded-builds';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { envFlag, useLinkedEnvironment } from '../../lib/repo-link/linked-env';

/** One application of a temporary instance, in the shape of the listing. */
const inInstance = (app: AppSummary): AppGroup => ({
  id: app.id,
  type: 'standalone',
  name: app.name,
  slug: app.slug,
  status: app.status,
  category: 'user',
  clusterId: app.clusterId,
  stackInstanceId: app.stackInstanceId,
  componentCount: 1,
  components: [app],
});

export default class AppList extends Command {
  static readonly description =
    'List all applications in the cluster. Those of temporary instances are left out, unless --instances asks for them.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --expanded',
    '<%= config.bin %> <%= command.id %> --output json',
    '<%= config.bin %> <%= command.id %> --superseded',
    '<%= config.bin %> <%= command.id %> --instances',
  ];

  static readonly flags = {
    env: envFlag,
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster name or ID (default: auto-detect when only one cluster exists)',
    }),
    expanded: Flags.boolean({
      char: 'x',
      description: 'Show the individual components of composed apps and stacks',
      default: false,
    }),
    superseded: Flags.boolean({
      description:
        'Show only the applications that follow their branch and run an older build than its newest',
      default: false,
      exclusive: ['expanded'],
    }),
    instances: Flags.boolean({
      description:
        'Also show the applications of temporary instances. Other commands take one by its short name',
      default: false,
      exclusive: ['superseded'],
    }),
    output: Flags.string({
      char: 'o',
      description: 'Output format',
      options: ['table', 'json'],
      default: 'table',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(AppList);
    const target = await useLinkedEnvironment({
      env: flags.env,
      cluster: flags.cluster,
    }).catch((error: Error) => this.error(error.message));
    const spinner = ora('Fetching applications...').start();

    try {
      const cluster = await resolveClusterRef(target.cluster, {
        allowRetired: true,
      });
      const service = await CliAppService.create(cluster.id);
      if (flags.superseded) {
        const behind = await service.getSupersededBuilds();
        spinner.stop();
        console.log(
          flags.output === 'json'
            ? JSON.stringify(behind, null, 2)
            : `\n${supersededLines(behind)
                .map((line) => (line ? `  ${line}` : ''))
                .join('\n')}\n`,
        );
        return;
      }
      const groups = await service.listAppGroups({ stacks: true });
      const temporary = flags.instances
        ? (await service.listInstanceApps()).map(inInstance)
        : [];

      spinner.stop();

      if (flags.output === 'json') {
        console.log(JSON.stringify([...groups, ...temporary], null, 2));
        return;
      }

      if (groups.length + temporary.length === 0) {
        console.log(
          chalk.yellow('\n  No applications found in this cluster.\n'),
        );
        return;
      }

      const retired = cluster.retired ? chalk.dim(' (retired)') : '';
      console.log(
        `\n  ${chalk.cyan('Applications on')} ${cluster.name}${retired}\n`,
      );
      console.log(
        chalk.dim(
          `  ${'NAME'.padEnd(30)} ${'SLUG'.padEnd(26)} ${'STATUS'.padEnd(14)} ${'REPLICAS'.padEnd(10)} ${'KIND'.padEnd(12)} ${'EXPOSURE'.padEnd(10)} LAST DEPLOY`,
        ),
      );
      console.log(chalk.dim('  ' + '─'.repeat(119)));

      for (const group of groups) {
        this.printGroup(group, flags.expanded);
      }
      if (temporary.length) {
        console.log(
          chalk.dim(
            '\n  In temporary instances. See when they go away with: flui stack instance list',
          ),
        );
        for (const group of temporary) this.printGroup(group, false);
      }

      const appCount = groups.reduce((n, g) => n + g.componentCount, 0);
      const composed = groups.filter((g) => g.type === 'composed').length;
      const stacks = groups.filter((g) => g.stackId).length;
      const apps = groups.length - stacks;
      const stackWord = stacks === 1 ? 'stack' : 'stacks';
      console.log('');
      console.log(
        chalk.dim(
          `  ${apps} app${apps === 1 ? '' : 's'}` +
            (stacks > 0 ? `, ${stacks} ${stackWord}` : '') +
            (composed > 0 ? ` (${appCount} components)` : '') +
            (temporary.length
              ? `, ${temporary.length} in temporary instances`
              : '') +
            (composed > 0 && !flags.expanded
              ? chalk.dim(' · use --expanded to list components')
              : ''),
        ),
      );
      console.log('');
    } catch (error: any) {
      spinner.fail('Failed to fetch applications');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }
  }

  private printGroup(group: AppGroup, expanded: boolean): void {
    if (group.type === 'standalone') {
      const app = group.components[0];
      this.printRow({
        name: group.name,
        slug: group.slug,
        status: group.status,
        replicas: String(app?.replicas ?? '-'),
        kind: (app?.kind || '').toLowerCase(),
        exposure: (app?.exposure || '').toLowerCase(),
        lastDeploy: app?.lastDeployedAt,
      });
      return;
    }

    const marker = expanded ? '▾' : '▸';
    const primary = group.components.find((c) => c.isPrimary);
    this.printRow({
      name: `${marker} ${group.name} (${group.componentCount})`,
      slug: group.slug,
      status: group.status,
      replicas: group.replicas == null ? '-' : String(group.replicas),
      kind: group.stackId ? 'stack' : 'composed',
      exposure: (primary?.exposure || '').toLowerCase(),
      lastDeploy: undefined,
    });

    if (!expanded) return;
    const children = [...group.components].sort(
      (a, b) => Number(b.isPrimary ?? false) - Number(a.isPrimary ?? false),
    );
    children.forEach((c, i) => {
      const branch = i === children.length - 1 ? '└' : '├';
      const short = c.slug.startsWith(`${group.slug}-`)
        ? c.slug.slice(group.slug.length + 1)
        : c.slug;
      const shown = group.stackId ? (c.componentName ?? c.name) : short;
      this.printRow({
        name: `    ${branch} ${shown}${c.isPrimary ? chalk.dim(' (primary)') : ''}`,
        slug: c.slug,
        status: c.status,
        replicas: String(c.replicas ?? '-'),
        kind: (c.kind || '').toLowerCase(),
        exposure: (c.exposure || '').toLowerCase(),
        lastDeploy: c.lastDeployedAt,
        dim: true,
      });
    });
  }

  private printRow(r: {
    name: string;
    slug?: string;
    status: string;
    replicas: string;
    kind: string;
    exposure: string;
    lastDeploy?: string;
    dim?: boolean;
  }): void {
    const visibleLen = r.name.replace(/\x1b\[[0-9;]*m/g, '').length;
    const namePad = r.name + ' '.repeat(Math.max(0, 30 - visibleLen));
    const status = this.colorStatus(r.status.padEnd(14));
    const last = r.lastDeploy
      ? new Date(r.lastDeploy).toLocaleString()
      : chalk.dim('—');
    const line = `  ${namePad} ${(r.slug ?? '').padEnd(26)} ${status} ${r.replicas.padEnd(10)} ${r.kind.padEnd(12)} ${r.exposure.padEnd(10)} ${last}`;
    console.log(r.dim ? chalk.dim(line) : line);
  }

  private colorStatus(status: string): string {
    const s = status.trim().toLowerCase();
    if (s === 'running') return chalk.green(status);
    if (s === 'stopped') return chalk.yellow(status);
    if (s === 'failed' || s === 'degraded') return chalk.red(status);
    if (s === 'waiting_for_room') return chalk.yellow(status);
    if (s === 'provisioning' || s === 'updating') return chalk.blue(status);
    return chalk.dim(status);
  }
}
