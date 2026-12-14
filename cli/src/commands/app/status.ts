import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { CliAppService } from '../../lib/services/cli-app.service';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { envFlag, linkedAppTarget } from '../../lib/repo-link/linked-env';
import {
  udpPortLine,
  udpPortsHint,
  type UdpPortsView,
} from '../../lib/udp-ports';

/** Where a copy runs; nothing when the machine is not shown to the caller. */
function placementOf(pod: {
  node?: string | null;
  role?: string | null;
  serverType?: string | null;
  region?: string | null;
}): string {
  if (pod.node) {
    return [pod.node, pod.role, pod.serverType, pod.region]
      .filter(Boolean)
      .join(' · ');
  }
  return pod.node === null ? chalk.yellow('waiting for a node') : '';
}

export default class AppStatus extends Command {
  static readonly description = 'Show live runtime status of an application';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-api',
    '<%= config.bin %> <%= command.id %> my-api --output json',
  ];

  static readonly args = {
    name: Args.string({
      description:
        'Application name or slug (default: the application linked to this repository)',
      required: false,
    }),
  };

  static readonly flags = {
    env: envFlag,
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster name or ID (default: auto-detect when only one cluster exists)',
    }),
    output: Flags.string({
      char: 'o',
      description: 'Output format',
      options: ['table', 'json'],
      default: 'table',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AppStatus);
    const target = await linkedAppTarget({
      env: flags.env,
      app: args.name,
      cluster: flags.cluster,
    }).catch((error: Error) => this.error(error.message));
    const spinner = ora(`Fetching status for "${target.app}"...`).start();

    try {
      const { id: clusterId } = await resolveClusterRef(target.cluster);
      const service = await CliAppService.create(clusterId);
      const app = await service.getAppByName(target.app);
      const [runtime, endpoints, availability, udpPorts] = await Promise.all([
        service.getRuntime(app.id),
        service.listEndpoints(app.id).catch(() => []),
        service.getAvailability(app.id).catch(() => null),
        service.getUdpPorts(app.id).catch(() => null),
      ]);

      spinner.stop();

      if (flags.output === 'json') {
        console.log(
          JSON.stringify(
            { app, runtime, endpoints, availability, udpPorts },
            null,
            2,
          ),
        );
        return;
      }

      console.log(chalk.cyan(`\n  ${app.name}\n`));
      console.log(`  ${chalk.bold('ID:')}         ${app.id}`);
      console.log(
        `  ${chalk.bold('Status:')}     ${this.colorStatus(app.status)}`,
      );
      console.log(
        `  ${chalk.bold('Kind:')}       ${(app.kind || '').toLowerCase()}`,
      );
      console.log(
        `  ${chalk.bold('Exposure:')}   ${(app.exposure || '').toLowerCase()}`,
      );
      if (app.lastDeployedAt) {
        console.log(
          `  ${chalk.bold('Deployed:')}   ${new Date(app.lastDeployedAt).toLocaleString()}`,
        );
      }

      console.log(chalk.cyan('\n  Replicas\n'));
      const r = runtime.replicas;
      const ready = r.ready ?? 0;
      const desired = r.desired ?? 0;
      const replicaColor =
        ready === desired && desired > 0 ? chalk.green : chalk.yellow;
      console.log(`  ${chalk.bold('Desired:')}    ${desired}`);
      console.log(
        `  ${chalk.bold('Ready:')}      ${replicaColor(String(ready))}`,
      );
      const wait = runtime.waitingForRoom;
      if (wait) {
        console.log(
          `  ${chalk.bold('Waiting:')}    ${chalk.yellow(String(wait.replicas))} ${chalk.dim('for a node with room')}`,
        );
        console.log(`  ${chalk.dim(wait.says)}`);
      } else if (r.unavailable) {
        console.log(
          `  ${chalk.bold('Unavailable:')} ${chalk.red(String(r.unavailable))}`,
        );
      }
      if (runtime.refused) {
        console.log(
          `  ${chalk.bold('Refused:')}    ${chalk.red(runtime.refused)}`,
        );
      }

      if (runtime.restartPending) {
        const what = runtime.restartPending.changes.length
          ? runtime.restartPending.changes.join(', ')
          : 'saved variables';
        const detail = chalk.dim(`— ${what}`);
        console.log(
          `  ${chalk.bold('Pending:')}    ${chalk.yellow('restart to apply')} ${detail}`,
        );
        console.log(chalk.dim(`  flui app restart ${target.app}`));
      }
      for (const pod of runtime.pods ?? []) {
        const where = placementOf(pod);
        const state = pod.ready
          ? chalk.green('ready')
          : chalk.yellow(pod.phase.toLowerCase());
        console.log(
          `  ${chalk.dim(pod.name.padEnd(46))} ${state.padEnd(18)} ${where}`,
        );
      }

      if (runtime.containers.length > 0) {
        console.log(chalk.cyan('\n  Containers\n'));
        for (const c of runtime.containers) this.printContainer(c);
      }

      if (endpoints.length > 0) {
        console.log(chalk.cyan('\n  Endpoints\n'));
        for (const e of endpoints) this.printEndpoint(e);
      }

      this.printUdpPorts(udpPorts);

      if (availability) {
        console.log(chalk.cyan('\n  Availability\n'));
        console.log(
          availability.highlyAvailable
            ? `  ${chalk.green('Survives losing a worker')}`
            : `  ${chalk.yellow('Does not survive losing a worker')}`,
        );
        for (const reason of availability.reasons) {
          console.log(`  ${chalk.dim('·')} ${reason.message}`);
        }
      }

      console.log('');
    } catch (error: any) {
      spinner.fail('Failed to fetch status');
      console.log(chalk.red(`\n  Error: ${error.message}\n`));
      this.exit(1);
    }
  }

  private printUdpPorts(view: UdpPortsView | null): void {
    if (!view?.ports.length) return;
    console.log(chalk.cyan('\n  UDP ports\n'));
    for (const p of view.ports) {
      const line = udpPortLine(p);
      console.log(`  ${p.state === 'open' ? line : chalk.yellow(line)}`);
    }
    const hint = udpPortsHint(view);
    if (hint) console.log(`  ${chalk.dim(hint)}`);
  }

  private printEndpoint(e: {
    fqdn: string;
    tlsEnabled: boolean;
    endpointType: string;
    hostnameMode: string;
    certificateStatus?: string;
    certificateMessage?: string;
    reconciliationStatus?: string;
  }): void {
    const scheme = e.tlsEnabled ? 'https' : 'http';
    const url = `${scheme}://${e.fqdn}`;
    console.log(`  ${chalk.bold('URL:')}        ${chalk.cyan(url)}`);
    const meta = [
      e.endpointType,
      e.hostnameMode,
      e.tlsEnabled ? 'tls' : 'no-tls',
    ]
      .filter(Boolean)
      .join(' · ');
    console.log(`  ${chalk.dim(meta)}`);
    if (e.certificateStatus && e.certificateStatus !== 'ISSUED') {
      const color = e.certificateStatus === 'FAILED' ? chalk.red : chalk.yellow;
      console.log(
        `  ${chalk.bold('Cert:')}       ${color(e.certificateStatus)}${
          e.certificateMessage ? ` — ${e.certificateMessage}` : ''
        }`,
      );
    }
  }

  private printContainer(c: any): void {
    console.log(`  ${chalk.bold(c.name)}`);
    console.log(`    ${chalk.dim('image:')}   ${c.image}`);
    const req = c.requests;
    const lim = c.limits;
    if (req.cpu || req.memory) {
      console.log(
        `    ${chalk.dim('requests:')} cpu=${req.cpu ?? '-'}  mem=${req.memory ?? '-'}`,
      );
    }
    if (lim.cpu || lim.memory) {
      console.log(
        `    ${chalk.dim('limits:')}   cpu=${lim.cpu ?? '-'}  mem=${lim.memory ?? '-'}`,
      );
    }
    if (c.usage) {
      const u = c.usage;
      console.log(
        `    ${chalk.dim('usage:')}    cpu=${u.cpu ?? '-'}  mem=${u.memory ?? '-'}`,
      );
    }
  }

  private colorStatus(status: string): string {
    const s = status.toLowerCase();
    if (s === 'running') return chalk.green(status);
    if (s === 'stopped') return chalk.yellow(status);
    if (s === 'failed' || s === 'degraded') return chalk.red(status);
    if (s === 'waiting_for_room') return chalk.yellow(status);
    if (s === 'provisioning' || s === 'updating') return chalk.blue(status);
    return chalk.dim(status);
  }
}
