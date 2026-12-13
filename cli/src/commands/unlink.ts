import { Command } from '@oclif/core';
import chalk from 'chalk';
import { findLink, repoRoot } from '../lib/repo-link/link-file';
import { unlinkRepo } from '../lib/repo-link/link-setup';
import { printOutcomes } from '../lib/repo-link/print-outcomes';

export default class Unlink extends Command {
  static readonly description =
    'Undo `flui link` in this repository: remove the link, the Flui block in AGENTS.md, the Flui skill and the `flui` MCP entries. Everything else in those files stays as it is.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  async run(): Promise<void> {
    await this.parse(Unlink);
    let root: string;
    try {
      root = findLink(process.cwd())?.root ?? repoRoot(process.cwd());
    } catch {
      root = repoRoot(process.cwd());
    }
    const outcomes = unlinkRepo(root);
    if (!outcomes.length) {
      console.log(chalk.dim('\n  Nothing from flui link was found here.\n'));
      return;
    }
    console.log(chalk.cyan('\n  Unlinked from Flui\n'));
    printOutcomes(root, outcomes);
    console.log('');
  }
}
