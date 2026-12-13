import chalk from 'chalk';
import { displayPath, FileOutcome } from './repo-files';
import { HygieneFinding, describeFinding } from './agent-hygiene';

const ACTION_COLOR: Record<FileOutcome['action'], (s: string) => string> = {
  created: chalk.green,
  updated: chalk.cyan,
  unchanged: chalk.dim,
  removed: chalk.yellow,
  skipped: chalk.yellow,
};

export function printOutcomes(root: string, outcomes: FileOutcome[]): void {
  for (const o of outcomes) {
    const note = o.note ? chalk.dim(` — ${o.note}`) : '';
    console.log(
      `  ${ACTION_COLOR[o.action](o.action.padEnd(9))} ${displayPath(root, o.path)}${note}`,
    );
  }
}

export function printHygiene(
  findings: HygieneFinding[],
  options: { reportClean?: boolean } = {},
): void {
  if (!findings.length) {
    if (options.reportClean) {
      console.log(
        chalk.green(
          '  ✓ No other deployment instructions, skills or MCP servers found for the agents on this machine.\n',
        ),
      );
    }
    return;
  }
  console.log(chalk.cyan('\n  Elsewhere on this machine\n'));
  for (const finding of findings) {
    console.log(`  ${chalk.yellow('!')} ${describeFinding(finding)}`);
  }
  console.log(
    chalk.dim(
      '\n  These reach every repository and can lead an agent away from Flui here. Flui leaves files outside this repository alone: narrow or remove the ones that do not apply to it.\n',
    ),
  );
}
