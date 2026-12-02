import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import {
  openControlPlane,
  printControlPlaneError,
} from '../../lib/control-plane-api';
import { printContextBanner } from '../../lib/context-banner';
import type { VulnerabilityReport } from 'src/modules/security/vulnerabilities.core';

const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
type Severity = (typeof SEVERITIES)[number];
type ImageReport = VulnerabilityReport['images'][number];

export default class EnvVulnerabilities extends Command {
  static readonly description =
    "Known vulnerabilities in what runs on the environment: the inventory matched with the findings Flui publishes for its releases' images. Exploited ones first. A build the findings do not cover is shown as not assessed, never as clean.";

  static readonly flags = {
    severity: Flags.string({
      description: 'Only this severity and above',
      options: [...SEVERITIES],
    }),
    json: Flags.boolean({ description: 'Print the report as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvVulnerabilities);
    if (!flags.json) printContextBanner();
    try {
      const { cluster, api } = await openControlPlane(await getNestApp());
      const report = await api.get<VulnerabilityReport>(
        `/infrastructure/clusters/${cluster.id}/inventory/vulnerabilities`,
      );
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      const floor = flags.severity
        ? SEVERITIES.indexOf(flags.severity as Severity)
        : SEVERITIES.length;
      console.log(summaryLine(report));
      for (const image of report.images) printImage(image, floor);
    } catch (error) {
      printControlPlaneError(error);
      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }
}

function summaryLine(report: VulnerabilityReport): string {
  const s = report.summary;
  const exploited = chalk.red(`${s.kev} exploited`);
  const unassessed = chalk.yellow(`${s.notAssessed} not assessed`);
  const source = report.feedGeneratedAt
    ? chalk.dim(` (findings of ${report.feedGeneratedAt})`)
    : chalk.dim(' (no findings could be read)');
  return `${exploited}, ${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.low} low; ${unassessed}${source}`;
}

function printImage(image: ImageReport, floor: number): void {
  const where = `${image.namespace}/${image.component}`;
  if (!image.assessed) {
    console.log(chalk.dim(`  ${where} ${image.image}: not assessed`));
    return;
  }
  const shown = image.findings.filter(
    (f) => f.kev || SEVERITIES.indexOf(f.severity as Severity) <= floor,
  );
  if (!shown.length) return;
  console.log(`  ${chalk.bold(where)} ${image.image}`);
  for (const f of shown) {
    const fix = f.fixedIn ? `fixed in ${f.fixedIn}` : 'no fix yet';
    const exploited = f.kev ? chalk.red('EXPLOITED ') : '';
    console.log(
      `    ${exploited}${f.severity} ${f.id} ${f.package} ${f.installed}, ${fix}`,
    );
  }
}
