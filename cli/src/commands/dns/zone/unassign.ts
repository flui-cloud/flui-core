import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { DnsClient } from '../../../lib/dns-client';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import { resolveAssignment } from '../../../lib/resolve-dns-assignment';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmPrompt } from '../../../lib/prompts';

/**
 * Once a zone is unassigned nothing can tell which of its records the cluster
 * published, so they are withdrawn first.
 */
export default class DnsZoneUnassign extends Command {
  static readonly description =
    'Withdraw the records Flui published for a cluster in a zone, then unassign the zone';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> dawit.blog',
    '<%= config.bin %> <%= command.id %> dawit.blog --cluster production --yes',
  ];
  static readonly args = {
    zone: Args.string({
      description: 'Zone name or id, as listed by `flui dns zone status`',
      required: true,
    }),
  };
  static readonly flags = {
    cluster: Flags.string({ description: 'Cluster name or id' }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Skip confirmation',
      default: false,
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DnsZoneUnassign);
    printContextBanner();

    const cluster = await resolveClusterRef(flags.cluster);
    const dns = DnsClient.fromConfig();
    const assignment = await resolveAssignment(dns, cluster, args.zone);
    const zoneName = assignment.dnsZone.zoneName;

    if (!flags.yes) {
      const ok = await confirmPrompt(
        chalk.yellow(
          `Withdraw the records Flui published for ${cluster.name} in ${zoneName} and unassign the zone? Applications on ${cluster.name} stop answering under it`,
        ),
        false,
      );
      if (!ok) {
        this.log(chalk.green('Cancelled'));
        return;
      }
    }

    const spinner = flags.json
      ? null
      : ora(`Withdrawing ${cluster.name}'s records in ${zoneName}...`).start();
    try {
      await dns.removeAssignment(cluster.id, assignment.id);
    } catch (err) {
      spinner?.fail('Not unassigned');
      this.error((err as Error).message, { exit: 1 });
    }

    if (flags.json) {
      this.log(
        JSON.stringify(
          { cluster, zone: zoneName, assignmentId: assignment.id },
          null,
          2,
        ),
      );
      return;
    }
    spinner?.succeed(`${zoneName} unassigned from ${cluster.name}`);
    this.log(
      chalk.dim(
        `   Flui withdrew the records it had published for ${cluster.name} in ${zoneName} first.\n`,
      ),
    );
  }
}
