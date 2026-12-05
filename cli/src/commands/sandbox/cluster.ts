import { Args, Command, Flags } from '@oclif/core';
import { ApiError } from '../../lib/api-client';
import { printContextBanner } from '../../lib/context-banner';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { SandboxClient } from '../../lib/sandbox-client';
import { sandboxSettingsLines } from '../../lib/sandbox-settings-view';

/**
 * Where new guest areas are built. Areas waiting on the previous cluster are
 * retired; areas guests hold stay until they end, so moving with any held
 * needs --force.
 */
export default class SandboxCluster extends Command {
  static readonly description =
    'Choose the workload cluster new guest areas are built on';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> sbx-contabo',
    '<%= config.bin %> <%= command.id %> sbx-contabo --force',
    '<%= config.bin %> <%= command.id %> --environment',
  ];
  static readonly args = {
    cluster: Args.string({ description: 'Cluster name or id' }),
  };
  static readonly flags = {
    environment: Flags.boolean({
      default: false,
      description: 'Use the environment’s cluster again',
    }),
    force: Flags.boolean({
      default: false,
      description:
        'Move even though guests hold areas on the current cluster; they stay there until they end',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxCluster);
    if (!args.cluster && !flags.environment) {
      this.error('Name the cluster, or pass --environment.', { exit: 2 });
    }
    if (!flags.json) printContextBanner();
    const clusterId = flags.environment
      ? null
      : (await resolveClusterRef(args.cluster)).id;
    try {
      const settings = await SandboxClient.fromConfig().setCluster(
        clusterId,
        flags.force,
      );
      if (flags.json) {
        this.log(JSON.stringify(settings, null, 2));
        return;
      }
      this.log('');
      for (const line of sandboxSettingsLines(settings)) this.log(line);
      this.log('');
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 409) {
        this.error(`${error.message}`, { exit: 1 });
      }
      throw error;
    }
  }
}
