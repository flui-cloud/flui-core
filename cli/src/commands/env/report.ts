import { Command, Flags } from '@oclif/core';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  StatusReport,
  reportText,
} from 'src/modules/status-report/status-report.core';
import type { StatusReportDestinationView } from 'src/modules/status-report/status-report-sender.service';

export default class EnvReport extends Command {
  static readonly description =
    "Where the installation stands: versions, clusters and their nodes' updates and reboots, alerts by rule, access requests and temporary grants, the SSH CA. No application data. --json prints the public flui.status/v1 document.";

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the flui.status/v1 document' }),
    'send-to': Flags.string({
      description:
        'Send the report every hour to a pilot centre at this https address (needs the installation keys)',
      dependsOn: ['token'],
    }),
    token: Flags.string({ description: 'The token the pilot centre gave you' }),
    'stop-sending': Flags.boolean({
      description: 'Stop sending the report',
      exclusive: ['send-to'],
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvReport);
    const config = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: config.getApiUrlOrThrow(),
      apiKey: config.getApiKeyOrThrow(),
    });
    if (flags['send-to'] || flags['stop-sending']) {
      const destination = flags['stop-sending']
        ? await api.delete<StatusReportDestinationView>(
            '/installation/status-report/destination',
          )
        : await api.put<StatusReportDestinationView>(
            '/installation/status-report/destination',
            {
              url: flags['send-to'],
              token: flags.token,
            },
          );
      this.log(
        flags.json
          ? JSON.stringify(destination, null, 2)
          : sendingLine(destination),
      );
      return;
    }
    const report = await api.get<StatusReport>('/installation/status-report');
    this.log(flags.json ? JSON.stringify(report, null, 2) : reportText(report));
  }
}

function sendingLine(destination: StatusReportDestinationView): string {
  if (!destination.sending) return 'The report is no longer sent.';
  return `Sending to ${destination.url}; last send: ${destination.lastOutcome ?? 'not yet'}.`;
}
