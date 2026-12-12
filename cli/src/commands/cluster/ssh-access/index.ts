import { Args, Command, Flags } from '@oclif/core';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import {
  SshAccessView,
  printSshAccess,
  sshAccessApi,
  sshAccessPath,
} from '../../../lib/ssh-access-view';

export default class ClusterSshAccess extends Command {
  static readonly summary = 'How the servers of a cluster accept SSH';

  static readonly description =
    'Per server: whether SSH accepts a password, how root may log in, and the personal keys it accepts. ' +
    'On servers you brought, SSH stays open and your own key logs you in, with or without Flui; `flui ssh` works too, and the provider console is the last resort.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> my-cluster'];

  static readonly args = {
    cluster: Args.string({ description: 'Cluster name or ID', required: true }),
  };

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the state as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ClusterSshAccess);
    const { id, name } = await resolveClusterRef(args.cluster);
    const view = await sshAccessApi()
      .get<SshAccessView>(sshAccessPath(id))
      .catch((error: Error) => this.error(error.message));
    if (flags.json) {
      this.log(JSON.stringify(view, null, 2));
      return;
    }
    printSshAccess((line) => this.log(line), name, view);
  }
}
