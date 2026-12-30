import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { logsSince } from '../../lib/log-since';
import {
  OverviewView,
  SignInsView,
  LogSourceView,
  serversNamed,
  signInsText,
} from '../../lib/logs';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class NodeSignIns extends Command {
  static readonly description =
    'Who tried to sign in to a server over SSH and was refused, and who got in. For whoever manages the infrastructure.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> main-worker-1',
    '<%= config.bin %> <%= command.id %> main-worker-1 --since 7d',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    server: Args.string({ description: 'Name of the server', required: true }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description:
        'Cluster of the server, by name or ID, when two have a server with this name',
    }),
    since: Flags.string({
      description:
        'How far back to read: a duration (30m, 2h, 7d) or a date (default: 24h)',
      default: '24h',
    }),
  };

  async run(): Promise<SignInsView> {
    const { args, flags } = await this.parse(NodeSignIns);
    const api = agentRequestsApi();
    let server: string;
    let from: string;
    try {
      from = logsSince(flags.since);
      const cluster = flags.cluster
        ? `?clusterId=${(await resolveClusterRef(flags.cluster)).id}`
        : '';
      const { sources } = await api.get<OverviewView>(
        `/logs/overview${cluster}`,
      );
      const found = serversNamed(args.server, sources);
      if (found.length > 1) {
        const on = await Promise.all(found.map(clusterOf));
        throw new Error(
          `${found.length} servers are called "${args.server}". Say which with --cluster: ${on.join(', ')}`,
        );
      }
      server = found[0].id!;
    } catch (error) {
      this.error((error as Error).message);
    }
    const query = new URLSearchParams({ server, from });
    const seen = await api.get<SignInsView>(`/logs/sign-ins?${query}`);
    if (!this.jsonEnabled()) this.log(signInsText(seen));
    return seen;
  }
}

/** Its name, or its id when it cannot be looked up: --cluster takes both. */
const clusterOf = async ({ clusterId }: LogSourceView): Promise<string> =>
  resolveClusterRef(clusterId!).then(
    ({ name }) => name,
    () => clusterId!,
  );
