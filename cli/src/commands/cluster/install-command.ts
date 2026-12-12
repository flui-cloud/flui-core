import { Args, Command, Flags } from '@oclif/core';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { closeNestApp, getNestApp } from '../../lib/nest-app';
import {
  IssuedInstallCommand,
  installGuideLines,
  issueInstallCommand,
  runIssuedOnOwnedHost,
} from '../../lib/owned-host-install-command';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { CliSshService } from '../../services/cli-ssh.service';

export default class ClusterInstallCommand extends Command {
  static readonly description =
    'The command that installs a cluster on your own server, while it is being created: printed with every way to run it, from your computer over SSH or on the server, or run here with --run over your SSH access. Each call issues a new single-use command, valid for an hour.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> edge',
    '<%= config.bin %> <%= command.id %> edge --run',
    '<%= config.bin %> <%= command.id %> edge --run --user ubuntu --ssh-key ~/.ssh/id_ed25519',
  ];

  static readonly args = {
    cluster: Args.string({
      description: 'Name or ID of the cluster being created on your server',
      required: true,
    }),
  };

  static readonly flags = {
    run: Flags.boolean({
      description:
        'Open the server with your own SSH access and run the command there. Your key or password stays on this machine.',
      default: false,
    }),
    user: Flags.string({
      description: 'With --run: SSH user on the server, root or one with sudo.',
      default: 'root',
    }),
    'ssh-key': Flags.string({
      description:
        'With --run: private key that already opens the server. Without it, a key that already works is found, or one is authorized with the server password, asked once and never stored (or FLUI_SSH_PASSWORD).',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ClusterInstallCommand);
    const storage = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: storage.getApiUrlOrThrow(),
      apiKey: storage.getApiKeyOrThrow(),
    });

    let ref: { id: string; name: string };
    try {
      ref = await resolveClusterRef(args.cluster);
    } catch (error: any) {
      this.error(error.message, { exit: 1 });
    }

    let issued: IssuedInstallCommand;
    try {
      issued = await issueInstallCommand(api, ref.id);
    } catch (error: any) {
      const message = error.response?.data?.message ?? error.message;
      this.error(String(message), { exit: 1 });
    }

    if (!flags.run) {
      console.log('');
      for (const line of installGuideLines(issued, ref.name)) console.log(line);
      return;
    }

    if (!issued.host) {
      this.error(
        'This cluster names no server to open. Run the command on it yourself: drop --run to print it.',
        { exit: 1 },
      );
    }
    const ran = await runIssuedOnOwnedHost(
      issued,
      {
        host: issued.host,
        user: flags.user,
        sshKey: flags['ssh-key'],
        name: ref.name,
      },
      async () => {
        const app = await getNestApp();
        return { ssh: app.get(CliSshService), close: closeNestApp };
      },
    );
    if (!ran) this.exit(1);
    console.log(
      '  It installs in the background; the creation goes on by itself. Follow it with `flui cluster list` or in the dashboard.\n',
    );
  }
}
