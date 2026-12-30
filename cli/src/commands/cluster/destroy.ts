import { Command, Args, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { listClusters } from '../../lib/cluster-listing';
import { confirmByTypingPrompt } from '../../lib/prompts';
import { GIVE_BACK_PASSWORD_NOTE } from '../../lib/own-server-give-back';
import { instancesLost } from '../../lib/instances-lost';
import { operationStepLine } from '../../lib/operation-step-line';
import {
  afterFailureLines,
  destroyPath,
  leftAtProviderLines,
  removeAnywayRefusal,
} from '../../lib/cluster-removal';

const POLL_INTERVAL_MS = 5000;
const MAX_WAIT_MS = 1_200_000;

export default class ClusterDestroy extends Command {
  static readonly description =
    'Permanently destroy a workload cluster and all its nodes. On your own servers the servers stay yours: each one is given back, cleared of what Flui installed and of its way in. For the control cluster use `flui env destroy`.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-workload-cluster',
    '<%= config.bin %> <%= command.id %> my-workload-cluster --force',
    '<%= config.bin %> <%= command.id %> my-workload-cluster --no-wait',
    '<%= config.bin %> <%= command.id %> my-workload-cluster --remove-anyway',
  ];

  static readonly args = {
    cluster: Args.string({
      description: 'Cluster name or ID to destroy',
      required: true,
    }),
  };

  static readonly flags = {
    force: Flags.boolean({
      char: 'f',
      description: 'Skip confirmation prompt',
      default: false,
    }),
    'no-wait': Flags.boolean({
      description: 'Return immediately after queuing deletion',
      default: false,
    }),
    'remove-anyway': Flags.boolean({
      description:
        'After a deletion that failed: remove the cluster from Flui even if something stays at the provider, and list what stayed',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ClusterDestroy);

    const configStorage = new ConfigStorage();
    const apiUrl = configStorage.getApiUrlOrThrow();
    const apiKey = configStorage.getApiKeyOrThrow();

    // resolveCluster()/resolveClusterRef() only search the local store, which
    // never holds workload clusters (they live in the control cluster's own
    // database) — listing straight from the API is the only way this command
    // can ever find the cluster it's meant to destroy.
    const { clusters, apiError } = await listClusters();
    if (apiError) {
      this.error(`Could not reach the API to find the cluster: ${apiError}`, {
        exit: 1,
      });
    }
    const needle = args.cluster.toLowerCase();
    const match = clusters.find(
      (c) => c.id === args.cluster || c.name.toLowerCase() === needle,
    );
    if (!match) {
      this.error(
        `Cluster "${args.cluster}" not found. Available clusters:\n` +
          clusters.map((c) => `  • ${c.name}  (${c.id})`).join('\n'),
        { exit: 1 },
      );
    }

    const clusterId = match.id;
    const clusterName = match.name;

    if (
      (match.metadata as { isObservabilityCluster?: boolean })
        ?.isObservabilityCluster
    ) {
      this.error(
        `"${clusterName}" is the control cluster. Use \`flui env destroy\` instead.`,
        { exit: 1 },
      );
    }

    const refusal =
      flags['remove-anyway'] && removeAnywayRefusal(clusterName, match.status);
    if (refusal) this.error(refusal, { exit: 1 });

    console.log(chalk.red('\n⚠️  DESTROY Workload Cluster\n'));
    console.log(`  ${chalk.bold('Name:')}    ${clusterName}`);
    console.log(`  ${chalk.bold('ID:')}      ${clusterId}`);
    console.log(`  ${chalk.bold('Status:')}  ${match.status}`);
    console.log(`  ${chalk.bold('Region:')}  ${match.region}`);
    console.log(`  ${chalk.bold('Nodes:')}   ${match.nodeCount}`);
    const apiClient = new ApiClient({ baseUrl: apiUrl, apiKey: apiKey });
    for (const line of await instancesLost(apiClient, clusterId)) {
      console.log(line);
    }
    console.log(chalk.red('\n  ⚠️  ALL DATA WILL BE PERMANENTLY LOST!\n'));
    if (match.provider === 'byos') {
      console.log(
        "  Your servers are not deleted: each one is given back, cleared of the cluster software and its data, of Flui's services, network and firewall, and of Flui's way in last. Your keys, users and packages stay.",
      );
      console.log(
        `  Make sure a key of yours opens them first (\`flui cluster ssh-access ${clusterName}\`): once given back, Flui can no longer get in.\n`,
      );
    }

    if (!flags.force) {
      console.log(
        chalk.yellow(
          `  To confirm, type the cluster name exactly: ${chalk.bold(clusterName)}`,
        ),
      );
      const confirmed = await confirmByTypingPrompt(
        chalk.yellow('  Cluster name'),
        clusterName,
      );
      if (!confirmed) {
        console.log(
          chalk.green('\n  Deletion cancelled (name did not match)\n'),
        );
        return;
      }
    }

    const spinner = ora('Queuing cluster deletion...').start();

    let operationId: string;
    try {
      const result = await apiClient.delete<{
        operation_id: string;
        status: string;
        estimated_duration: string;
      }>(destroyPath(clusterId, flags['remove-anyway']));
      operationId = result.operation_id;
      spinner.succeed('Deletion queued');
      console.log('');
      console.log(`  ${chalk.bold('Operation ID:')} ${operationId}`);
      console.log(
        `  ${chalk.bold('Estimated:')}    ${result.estimated_duration}`,
      );
      console.log('');
    } catch (error: any) {
      spinner.fail('Failed to queue deletion');
      const msg = error.response?.data?.message ?? error.message;
      console.log(chalk.red(`\n  Error: ${msg}\n`));
      this.exit(1);
    }

    if (flags['no-wait']) {
      console.log(
        chalk.dim('  Use `flui node list --cluster <name>` to check status.\n'),
      );
      return;
    }

    await this.waitForDeletion(apiClient, operationId, clusterName);
  }

  private async waitForDeletion(
    apiClient: ApiClient,
    operationId: string,
    clusterName: string,
  ): Promise<void> {
    console.log(
      chalk.dim(
        `  Waiting for deletion to complete (up to ${MAX_WAIT_MS / 60000} min)…`,
      ),
    );
    const waitSpinner = ora('Deleting cluster…').start();
    const started = Date.now();

    while (Date.now() - started < MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const result = await this.pollOperation(
        apiClient,
        operationId,
        clusterName,
        waitSpinner,
      );
      if (result === 'failed') this.exit(1);
      if (result === 'completed') return;
    }

    waitSpinner.warn('Timed out waiting for deletion');
    console.log(
      chalk.yellow(`\n  Operation is still running. Check status with:`),
    );
    console.log(chalk.dim(`    flui node list --cluster ${clusterName}\n`));
  }

  private async pollOperation(
    apiClient: ApiClient,
    operationId: string,
    clusterName: string,
    waitSpinner: ReturnType<typeof ora>,
  ): Promise<'completed' | 'failed' | 'pending'> {
    try {
      const op = await apiClient.get<{
        status: string;
        currentStepIndex: number;
        totalSteps: number;
        metadata?: any;
      }>(`/infrastructure/operations/${operationId}`);
      const givenBack = op.metadata?.givenBack as GivenBack[] | undefined;
      waitSpinner.text = givenBack?.length
        ? `Deleting cluster… ${op.metadata.message}`
        : `Deleting cluster… ${operationStepLine(op)}`;

      if (op.status === 'COMPLETED') {
        waitSpinner.succeed(chalk.green(`Cluster "${clusterName}" destroyed`));
        console.log('');
        const left = op.metadata?.leftAtProvider;
        if (givenBack) printGivenBack(givenBack);
        if (left?.length || !givenBack) {
          const paint = left?.length ? chalk.yellow : chalk.dim;
          console.log(paint(`${leftAtProviderLines(left).join('\n')}\n`));
        }
        return 'completed';
      }
      // Exiting here would throw oclif's ExitError into the catch below, which
      // swallows it as a polling failure and keeps retrying until the timeout.
      if (op.status === 'FAILED') {
        waitSpinner.fail('Deletion failed');
        const msg = op.metadata?.error ?? 'Unknown error';
        console.log(chalk.red(`\n  Error: ${msg}\n`));
        console.log(`${afterFailureLines(clusterName).join('\n')}\n`);
        return 'failed';
      }
    } catch {
      /* polling error — keep trying */
    }
    return 'pending';
  }
}

interface GivenBack {
  name: string;
  host?: string;
  outcome: string;
  problem?: string;
  passwordRuleKept?: boolean;
}

function printGivenBack(servers: GivenBack[]): void {
  for (const s of servers) {
    const where = s.host ? ` (${s.host})` : '';
    if (s.outcome === 'given-back') {
      console.log(`  ${chalk.green('✓')} ${s.name}${where} given back`);
    } else if (s.outcome === 'never-installed') {
      console.log(
        `  ${chalk.green('✓')} ${s.name}${where}: the install never ran there, nothing to give back`,
      );
    } else {
      console.log(`  ${chalk.yellow('!')} ${s.name}${where}: ${s.problem}`);
    }
  }
  if (
    servers.some((s) => s.outcome === 'failed' || s.outcome === 'incomplete')
  ) {
    console.log(
      chalk.yellow(
        '\n  Give the servers marked ! back yourself: `flui cluster uninstall-command` prints the command, or runs it with --run --host <address>.',
      ),
    );
  }
  if (servers.some((s) => s.passwordRuleKept)) {
    console.log(`\n  ${GIVE_BACK_PASSWORD_NOTE}`);
  }
  console.log('');
}
