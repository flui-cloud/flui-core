import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { alertsApi } from '../../lib/alert-destinations';
import {
  HISTORY_HEADER,
  InfrastructureAlert,
  historyRows,
  tableOf,
} from '../../lib/alert-history';

export default class AlertsHistory extends Command {
  static readonly description =
    'Alerts about nodes, sign-ins and the rest of the installation that no application owns, newest first';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --status firing',
    '<%= config.bin %> <%= command.id %> --limit 50 --json',
  ];

  static readonly flags = {
    status: Flags.string({
      description: 'Only alerts in this state',
      options: ['firing', 'resolved'],
    }),
    limit: Flags.integer({
      description: 'How many to show',
      default: 20,
      min: 1,
      max: 500,
    }),
    json: Flags.boolean({ description: 'Print the alerts as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(AlertsHistory);
    const query = new URLSearchParams({ limit: String(flags.limit) });
    if (flags.status) query.set('status', flags.status);
    let page: { alerts: InfrastructureAlert[]; firing: number };
    try {
      page = await alertsApi().get(
        `/observability/alerts/infrastructure?${query.toString()}`,
      );
    } catch (error: unknown) {
      const status = (error as { statusCode?: number }).statusCode;
      this.error(
        status === 403
          ? 'These alerts are shown to administrators and to whoever manages the infrastructure of the whole installation.'
          : `Could not read the alerts: ${(error as Error).message}`,
      );
    }

    if (flags.json) {
      this.log(JSON.stringify(page, null, 2));
      return;
    }
    if (page.alerts.length === 0) {
      this.log('\n  No alerts about the installation.\n');
      return;
    }
    this.log(
      `\n  ${chalk.bold(String(page.firing))} firing of ${page.alerts.length} shown\n`,
    );
    this.log(
      tableOf(HISTORY_HEADER, historyRows(page.alerts))
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n'),
    );
    this.log('');
  }
}
