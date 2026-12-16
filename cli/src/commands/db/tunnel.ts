import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { CliAppService } from '../../lib/services/cli-app.service';
import { listClusters, ClusterSummary } from '../../lib/cluster-listing';
import { CliSshService } from '../../services/cli-ssh.service';
import { readSecretKey } from '../../lib/db-secret';
import { resolveClusterSshTarget } from '../../lib/cluster-ssh-target';
import { resolveSshTarget } from '../../lib/resolve-ssh-target';
import { isControlClusterType } from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import {
  systemDbTarget,
  SYSTEM_DB_TARGET_NAMES,
} from '../../lib/system-db-target';
import { engineProfile, CliEngineProfile } from '../../lib/db-engine';
import {
  TUNNEL_HOST,
  assertTunnelPortFree,
  pickTunnelPort,
} from '../../lib/tunnel-local-port';

interface DbConnectionInfo {
  engine: string;
  database: string;
  user: string;
  namespace: string;
  podLabelSelector: string;
  clusterId: string;
  remotePort: number;
}

interface ResolvedDatabase {
  info: DbConnectionInfo;
  label: string;
  secretName: string;
  secretKeys: string[];
  profile: CliEngineProfile;
}

export default class DbTunnel extends Command {
  static readonly description =
    'Open a local tunnel to a Flui database so you can connect a native client\n' +
    '(psql/pgAdmin for Postgres, mariadb/DBeaver for MariaDB, an ORM). Flui databases\n' +
    'are not exposed outside the\n' +
    'cluster network — this forwards through the control plane over SSH + in-cluster\n' +
    'port-forward, so no public endpoint is opened. Stay in foreground; CTRL-C to close.\n\n' +
    "Two reserved names reach the platform's own databases instead of an application:\n" +
    `${SYSTEM_DB_TARGET_NAMES.join(' and ')}. Both are closed to the web console on purpose;\n` +
    'this is the only way in, and it needs platform-level authority.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> postgresql-051f58',
    '<%= config.bin %> <%= command.id %> postgresql-051f58 --local-port 5544',
    '<%= config.bin %> <%= command.id %> platform-postgres',
    '<%= config.bin %> <%= command.id %> identity-provider',
  ];

  static readonly args = {
    app: Args.string({
      description: `Database application name, slug, or id — or ${SYSTEM_DB_TARGET_NAMES.join(' / ')}`,
      required: true,
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster name or ID (default: auto-detect when only one exists)',
    }),
    'local-port': Flags.integer({
      description:
        'Local port to bind on 127.0.0.1; refused if another program holds it (default: 55432 for Postgres, 53306 for MariaDB, or the next free port)',
    }),
    retry: Flags.boolean({
      description:
        'Reconnect automatically if the SSH session drops. Disable with --no-retry.',
      default: true,
      allowNo: true,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DbTunnel);
    const spinner = ora('Resolving database...').start();

    try {
      const configStorage = new ConfigStorage();
      const apiUrl = configStorage.getApiUrlOrThrow();
      const apiKey = configStorage.getApiKeyOrThrow();
      const api = new ApiClient({ baseUrl: apiUrl, apiKey });
      const { clusters, apiError } = await listClusters();

      const { info, label, secretName, secretKeys, profile } =
        await this.resolveDatabase(api, args.app, () =>
          this.pickCluster(clusters, flags.cluster, apiError),
        );
      const { localPort, remoteForwardPort } = await this.choosePorts(
        spinner,
        flags['local-port'],
        profile.defaultLocalPort,
      );

      // The DB may live on a different cluster than the one used to list apps.
      const dbCluster = clusters.find((c) => c.id === info.clusterId);
      if (!dbCluster) {
        spinner.fail(`Cluster hosting ${label} (${info.clusterId}) not found`);
        this.exit(1);
        return;
      }
      const masterIp =
        dbCluster.masterIpAddress ??
        dbCluster.nodes?.find((n) => n.nodeType === 'master')?.ipAddress;
      if (!masterIp) {
        spinner.fail(`Master IP not available for cluster ${dbCluster.name}`);
        this.exit(1);
        return;
      }
      // A BYOS master is rarely root@22 — its real endpoint is in metadata.byos.
      // The foundations always live on the control cluster, which is the one
      // most likely to be BYOS; resolving it for both paths is a no-op anywhere
      // else, since a provisioned cluster resolves to exactly <ip>:22 as root.
      const direct = resolveClusterSshTarget(dbCluster, masterIp);
      // A workload on the Flui network is reached through the control, on its
      // network address; anything else keeps the direct route.
      const routed = isControlClusterType(dbCluster.clusterType)
        ? null
        : await resolveSshTarget(`${dbCluster.name}/master`).catch(() => null);
      const sshTarget = routed?.jump
        ? { ...routed.target, jump: routed.jump }
        : direct;
      spinner.succeed(`${label} → ${dbCluster.name} (${info.namespace})`);

      const remoteCommand = this.buildRemoteCommand(
        info.namespace,
        info.podLabelSelector,
        remoteForwardPort,
        info.remotePort,
      );

      const app2 = await getNestApp();
      const sshService = app2.get(CliSshService);

      // Password comes straight from the cluster Secret over SSH — never from the API.
      const password = await readSecretKey(
        sshService,
        sshTarget,
        info.namespace,
        secretName,
        secretKeys,
      );

      let attempt = 0;
      let userExit = false;
      const onSigint = () => {
        userExit = true;
      };
      process.on('SIGINT', onSigint);

      try {
        while (!userExit) {
          attempt += 1;
          if (attempt > 1) {
            await assertTunnelPortFree(localPort);
            console.log(
              chalk.yellow(`\n↻ Reconnecting (attempt ${attempt})...\n`),
            );
          } else {
            console.log(
              chalk.cyan(
                `\n🔌 Opening tunnel to ${sshTarget.host}. Press CTRL-C to close.\n`,
              ),
            );
          }
          const result = await sshService.sshForward({
            host: sshTarget.host,
            username: sshTarget.user,
            port: sshTarget.port,
            jump: 'jump' in sshTarget ? sshTarget.jump : undefined,
            forwards: [
              {
                localPort,
                remotePort: remoteForwardPort,
                bindAddress: TUNNEL_HOST,
              },
            ],
            remoteCommand,
            expectedForwardLines: 1,
            onReady: () =>
              this.printConnection(info, password, localPort, profile),
          });
          if (userExit || !flags.retry) break;
          console.log(
            chalk.yellow(
              `SSH session ended (status=${result.status}, signal=${result.signal}).`,
            ),
          );
          await new Promise((r) => setTimeout(r, 2000));
        }
      } finally {
        process.off('SIGINT', onSigint);
      }
    } catch (error) {
      spinner.fail('Failed to open tunnel');
      console.error(chalk.red(`\n❌ ${(error as Error).message}\n`));
      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }

  // Dashboard-created workload clusters exist only in the control cluster's
  // database, so resolve against the API-merged listing — the local store holds
  // only the clusters this CLI created.
  /**
   * A reserved name is answered before any application lookup: the two
   * foundations are not rows anybody owns, and the web console refuses both.
   */
  private async resolveDatabase(
    api: ApiClient,
    name: string,
    pickCluster: () => ClusterSummary,
  ): Promise<ResolvedDatabase> {
    const system = systemDbTarget(name);
    if (system) {
      const info = await api.get<DbConnectionInfo>(
        `/system/db/${system.key}/connection-info`,
      );
      return {
        info,
        label: system.key,
        secretName: system.secretName,
        secretKeys: system.secretKeys,
        profile: engineProfile(info.engine),
      };
    }
    const appService = await CliAppService.create(pickCluster().id);
    const app = await appService.getAppByName(name);
    // Coordinates + owner credentials (admin, audited server-side).
    const info = await api.get<DbConnectionInfo>(
      `/applications/${app.id}/db/connection-info`,
    );
    const profile = engineProfile(info.engine);
    return {
      info,
      label: app.slug,
      secretName: `${app.slug}-secret`,
      secretKeys: profile.secretPasswordKeys,
      profile,
    };
  }

  /**
   * The port the master forwards on stays the one asked for; only the local
   * end moves when the default is taken on this machine.
   */
  private async choosePorts(
    spinner: ReturnType<typeof ora>,
    requested: number | undefined,
    fallback: number,
  ): Promise<{ localPort: number; remoteForwardPort: number }> {
    const remoteForwardPort = requested ?? fallback;
    const localPort = await pickTunnelPort({ requested, fallback });
    if (localPort !== remoteForwardPort) {
      spinner.info(
        `${TUNNEL_HOST}:${remoteForwardPort} is in use on this machine; the tunnel listens on ${TUNNEL_HOST}:${localPort} instead.`,
      );
      spinner.start('Resolving database...');
    }
    return { localPort, remoteForwardPort };
  }

  private pickCluster(
    clusters: ClusterSummary[],
    wanted: string | undefined,
    apiError: string | undefined,
  ): ClusterSummary {
    const available = () =>
      clusters.map((c) => `  • ${c.name}  (${c.id})`).join('\n') +
      (apiError ? `\n\n(API listing unavailable: ${apiError})` : '');

    if (wanted) {
      const match = clusters.find(
        (c) => c.id === wanted || c.name.toLowerCase() === wanted.toLowerCase(),
      );
      if (match) return match;
      throw new Error(
        `Cluster "${wanted}" not found. Available clusters:\n${available()}`,
      );
    }
    if (clusters.length === 1) return clusters[0];
    if (clusters.length === 0) {
      throw new Error('No clusters found. Create one with `flui env create`.');
    }
    throw new Error(
      `Multiple clusters found. Specify one with --cluster:\n${available()}`,
    );
  }

  // Resolve the DB pod by label on the master and port-forward it on loopback.
  private buildRemoteCommand(
    namespace: string,
    selector: string,
    localPort: number,
    remotePort: number,
  ): string {
    const lines = [
      'set -e',
      `fuser -k -n tcp ${localPort} 2>/dev/null || true`,
      `POD=$(kubectl -n ${namespace} get pod -l ${selector} -o jsonpath='{.items[0].metadata.name}')`,
      'if [ -z "$POD" ]; then echo "no database pod found"; exit 1; fi',
      'trap "kill 0" INT TERM EXIT HUP',
      `kubectl -n ${namespace} port-forward --address 127.0.0.1 "pod/$POD" ${localPort}:${remotePort} &`,
      'wait',
    ];
    return `sh -c '${lines.join('\n')}'`;
  }

  private printConnection(
    info: DbConnectionInfo,
    password: string,
    localPort: number,
    profile: CliEngineProfile,
  ): void {
    const enc = encodeURIComponent(password);
    const url = `${profile.urlScheme}://${info.user}:${enc}@${TUNNEL_HOST}:${localPort}/${info.database}`;
    const client = profile.clientHint(
      info.user,
      info.database,
      localPort,
      password,
    );
    console.log(chalk.green('\n✅ Tunnel up. Connect a client to:\n'));
    console.log(`   ${chalk.bold('Host:')}     ${TUNNEL_HOST}`);
    console.log(`   ${chalk.bold('Port:')}     ${localPort}`);
    console.log(`   ${chalk.bold('Database:')} ${info.database}`);
    console.log(`   ${chalk.bold('User:')}     ${info.user}`);
    console.log(
      `   ${chalk.bold('Password:')} ${chalk.yellow(password || '(unavailable)')}`,
    );
    console.log(chalk.cyan('\n📝 Connection string:'));
    console.log(`   ${chalk.dim(url)}`);
    console.log(chalk.cyan(`\n🧪 ${profile.label} client:`));
    console.log(`   ${chalk.dim(client)}`);
    console.log(chalk.dim('\n   CTRL-C to close the tunnel.\n'));
  }
}
