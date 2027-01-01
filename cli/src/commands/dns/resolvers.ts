import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { DnsClient } from '../../lib/dns-client';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import type { NameServersView } from 'src/modules/name-servers/name-servers-view.core';
import { NameServersClient } from '../../lib/name-servers-client';
import { nameServerLines } from '../../lib/name-servers-render';
import { printContextBanner } from '../../lib/context-banner';

export default class DnsResolvers extends Command {
  static readonly description =
    'The name servers a cluster looks names up through, whether each of its servers gets an answer from them, ' +
    'and how names are checked before asking for a certificate. Change them with `add`, `remove` and `set`. ' +
    '--pin makes the certificate checks use public ones, whatever the cluster uses: a name published a moment ago ' +
    'can otherwise be seen as missing for up to an hour (cert-manager restarts once).';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --cluster production --pin',
  ];

  static readonly flags = {
    cluster: Flags.string({ description: 'Cluster name or id' }),
    pin: Flags.boolean({
      default: false,
      description: 'Check names for certificates through public resolvers',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(DnsResolvers);
    printContextBanner();

    const cluster = await resolveClusterRef(flags.cluster);
    const dns = DnsClient.fromConfig();
    const names = await this.nameServers(cluster.id);
    const state = flags.pin
      ? await dns.pinAcmeResolvers(cluster.id)
      : await dns.getAcmeResolvers(cluster.id);

    if (flags.json) {
      this.log(
        JSON.stringify(
          { cluster: cluster.name, nameServers: names, acmeResolvers: state },
          null,
          2,
        ),
      );
      return;
    }

    this.log('');
    if (names) {
      for (const line of nameServerLines(names, cluster.name)) this.log(line);
      this.log('');
    }
    if (!state) {
      this.log(
        chalk.yellow(`   cert-manager could not be read on ${cluster.name}.\n`),
      );
      return;
    }
    const mark = state.pinned ? chalk.green('✔') : chalk.yellow('!');
    this.log(`   ${mark} ${state.says}`);
    if (state.changed)
      this.log(chalk.dim('     Set just now; cert-manager restarts once.'));
    else if (!state.pinned)
      this.log(
        chalk.dim(
          `     Run ${chalk.cyan('flui dns resolvers --pin')} to set them.`,
        ),
      );
    this.log('');
  }

  /** Null on an installation older than the choice, or for who may not see them. */
  private async nameServers(
    clusterId: string,
  ): Promise<NameServersView | null> {
    return NameServersClient.fromConfig()
      .view(clusterId)
      .catch(() => null);
  }
}
