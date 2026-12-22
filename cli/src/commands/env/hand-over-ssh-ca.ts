import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import {
  openControlPlane,
  printControlPlaneError,
} from '../../lib/control-plane-api';
import { printContextBanner } from '../../lib/context-banner';
import { noteRebuildStep } from '../../lib/rebuild/rebuild-record';
import type { ClusterTrust } from 'src/modules/access/ca-rotation/ca-rotation.core';
import type { CaHandoverState } from 'src/modules/access/ca-rotation/ca-handover.core';

interface HandoverOperation {
  id: string;
  status: string;
  metadata: { handover?: CaHandoverState };
}

interface HandoverStart {
  needed: boolean;
  reason?: string;
  handover: HandoverOperation | null;
}

const HANDOVER = '/access/ca/handover';
const POLL_MS = 5_000;

type ControlPlaneApi = Awaited<ReturnType<typeof openControlPlane>>['api'];

export default class EnvHandOverSshCa extends Command {
  static readonly description =
    "After a rebuild from a platform backup: every node of every cluster stops trusting the lost installation's SSH CA and trusts this installation's, keeping any other key it trusts. Servers you brought are reached one last time with the lost CA, which Flui then forgets. Follows the handover until every node has it; running it again picks it up where it is.";

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --detach',
  ];

  static readonly flags = {
    detach: Flags.boolean({
      description: 'Start the handover and return; it goes on by itself',
    }),
    wait: Flags.integer({
      description: 'Minutes to follow the handover before returning',
      default: 15,
      min: 1,
    }),
    json: Flags.boolean({ description: 'Print the handover as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvHandOverSshCa);
    if (!flags.json) printContextBanner();
    try {
      const { api } = await openControlPlane(await getNestApp());
      const started = await api.post<HandoverStart>(HANDOVER, {});
      if (!started.needed || !started.handover) {
        noteRebuildStep(
          'ssh-ca',
          { handover: 'not needed' },
          { after: 'apply' },
        );
        if (flags.json) printJson(started);
        else console.log(chalk.bold(started.reason ?? 'Nothing to hand over.'));
        return;
      }
      const op = flags.detach
        ? started.handover
        : await this.follow(api, started.handover, flags);
      if (op.status === 'COMPLETED') {
        noteRebuildStep('ssh-ca', { handover: op.id }, { after: 'apply' });
      }
      if (flags.json) printJson(op);
      else this.describe(op);
      if (op.status !== 'COMPLETED' && !flags.detach) this.exit(1);
    } catch (error) {
      if ((error as { oclif?: unknown }).oclif) throw error;
      printControlPlaneError(error);
      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }

  /** Until it ends or the wait runs out; it goes on by itself either way. */
  private async follow(
    api: ControlPlaneApi,
    first: HandoverOperation,
    flags: { wait: number; json: boolean },
  ): Promise<HandoverOperation> {
    let op = first;
    const until = Date.now() + flags.wait * 60_000;
    let shown = '';
    while (op.status === 'IN_PROGRESS' && Date.now() < until) {
      if (!flags.json) shown = this.progress(op, shown);
      await new Promise((r) => setTimeout(r, POLL_MS));
      op =
        (await api.get<HandoverOperation | null>(`${HANDOVER}/current`)) ?? op;
    }
    return op;
  }

  /** One line per change, so following it does not repeat itself. */
  private progress(op: HandoverOperation, shown: string): string {
    const line = clusterLines(op.metadata.handover).join('\n');
    if (line && line !== shown) console.log(line);
    return line;
  }

  private describe(op: HandoverOperation): void {
    const state = op.metadata.handover;
    if (op.status === 'COMPLETED') {
      console.log(
        chalk.bold(
          "Done: every node trusts this installation's SSH CA instead of the lost one, and the lost CA is forgotten here. Take a new platform backup, since older ones still carry it.",
        ),
      );
      return;
    }
    console.log(
      chalk.bold(
        'The handover is still going on by itself. Run this again to follow it; a cluster that cannot be reached holds it back until it can.',
      ),
    );
    for (const line of clusterLines(state)) console.log(line);
  }
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function clusterLines(state: CaHandoverState | undefined): string[] {
  return Object.entries(state?.clusters ?? {}).map(
    ([id, trust]) => `  ${id}  ${summary(trust)}`,
  );
}

function summary(trust: ClusterTrust): string {
  if (trust.unreachable) return chalk.red(trust.unreachable);
  const parts = [chalk.green(`${trust.done.length} handed over`)];
  if (trust.pending.length)
    parts.push(chalk.yellow(`${trust.pending.length} waiting`));
  if (trust.failed.length) {
    parts.push(
      chalk.red(`${trust.failed.length} failed: ${trust.failed.join(', ')}`),
    );
  }
  return parts.join(', ');
}
