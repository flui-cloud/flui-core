import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import {
  openControlPlane,
  printControlPlaneError,
} from '../../lib/control-plane-api';
import { printContextBanner } from '../../lib/context-banner';
import {
  SealedCa,
  catchUpPromotion,
  forgetCa,
  leftoverCa,
  promoteNextCa,
} from '../../lib/vault/sealed-ca';
import type {
  CaRotationState,
  ClusterTrust,
} from 'src/modules/access/ca-rotation/ca-rotation.core';

interface RotationOperation {
  id: string;
  status: string;
  metadata: { rotation?: CaRotationState };
}

const ROTATIONS = '/access/ca/rotations';

type ControlPlaneApi = Awaited<ReturnType<typeof openControlPlane>>['api'];

export default class EnvRotateSshCa extends Command {
  static readonly description =
    "Rotate the environment's SSH CA, one step per run. --start makes a new CA in " +
    'this profile and has every node trust it beside the old one; running it again ' +
    'shows where the nodes are; once they all trust it, --promote hands it to Flui, ' +
    'which signs with it from then on; half an hour later every node trusts the new ' +
    'key alone and the old one is gone.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --start',
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --promote',
    '<%= config.bin %> <%= command.id %> --cancel',
  ];

  static readonly flags = {
    start: Flags.boolean({
      description:
        'Begin a new rotation: a new CA in this profile, trusted by every node beside the old one',
      exclusive: ['promote', 'cancel'],
    }),
    promote: Flags.boolean({
      description:
        'Once every node trusts the new key: hand it to Flui, which signs with it from then on and restarts its API',
    }),
    cancel: Flags.boolean({
      description:
        'Before the new key is handed over: every node goes back to the old key alone',
    }),
    json: Flags.boolean({ description: 'Print the rotation as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvRotateSshCa);
    if (!flags.json) printContextBanner();
    try {
      const { api } = await openControlPlane(await getNestApp());
      const current = await api.get<RotationOperation | null>(
        `${ROTATIONS}/current`,
      );
      const state = current?.metadata?.rotation;
      if (catchUpPromotion(state?.phase, state?.newPublicKey) && !flags.json) {
        console.log(
          chalk.yellow(
            'This profile now signs with the new key as well: the run that handed it over stopped before switching it here.',
          ),
        );
      }
      const op = await this.step(api, current, flags);
      if (!op) return;
      if (flags.json) {
        console.log(JSON.stringify(op, null, 2));
        return;
      }
      this.describe(op);
    } catch (error) {
      printControlPlaneError(error);
      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }

  /** One step of the rotation; null when the run only forgot a key left in the profile. */
  private async step(
    api: ControlPlaneApi,
    op: RotationOperation | null,
    flags: {
      start?: boolean;
      cancel?: boolean;
      promote?: boolean;
      json?: boolean;
    },
  ): Promise<RotationOperation | null> {
    const state = op?.metadata?.rotation;
    const underWay =
      !!op && ['PENDING', 'IN_PROGRESS'].includes(op.status) && !!state;
    if (flags.cancel) {
      if (!underWay) this.error('No rotation of the SSH CA is under way.');
      return api.post<RotationOperation>(`${ROTATIONS}/${op!.id}/cancel`, {});
    }
    if (!underWay)
      return this.startOrForget(api, op, !!flags.start, !!flags.json);
    if (flags.start)
      this.error('A rotation of the SSH CA is already under way.');
    if (state!.phase !== 'ready' || !flags.promote) return op;
    const privateKey = new SealedCa(
      undefined,
      undefined,
      'ca/next',
    ).privateKey();
    const promoted = await api.post<RotationOperation>(
      `${ROTATIONS}/${op!.id}/promote`,
      { privateKey },
    );
    promoteNextCa();
    return promoted;
  }

  /**
   * With no rotation under way, a plain run only tidies the profile and reports
   * the last rotation; starting another takes --start, so following one to its
   * end never begins the next by accident.
   */
  private async startOrForget(
    api: ControlPlaneApi,
    last: RotationOperation | null,
    start: boolean,
    json: boolean,
  ): Promise<RotationOperation | null> {
    const leftover = leftoverCa(last?.metadata?.rotation?.phase);
    if (leftover) {
      forgetCa(leftover);
      if (json) console.log(JSON.stringify({ forgotten: leftover }));
      else console.log(chalk.bold(FORGOTTEN[leftover]));
      return null;
    }
    if (!start) {
      if (json) console.log(JSON.stringify(last, null, 2));
      else console.log(chalk.bold(NOTHING_UNDER_WAY));
      return null;
    }
    const next = new SealedCa(undefined, undefined, 'ca/next');
    const publicKey = next.exists() ? next.publicKey() : next.create();
    return api.post<RotationOperation>(ROTATIONS, { publicKey });
  }

  private describe(op: RotationOperation): void {
    const state = op.metadata.rotation!;
    const lines: Record<string, string> = {
      'trust-both':
        'Every node is being told to trust the new key beside the old one. Run this again to follow it.',
      ready:
        'Every node trusts the new key. Run this again with --promote to hand it over: Flui signs with it from then on and restarts its API.',
      promoted:
        'Flui signs with the new key. The old one stays trusted for half an hour, until every certificate it signed has expired.',
      'trust-new': 'Every node is being told to trust the new key alone.',
      done: 'Done: every node trusts the new key alone. Take a new platform backup, since older ones still carry the old key. Run this again to forget it here.',
      cancelled: 'Cancelled: every node is going back to the old key alone.',
    };
    console.log(chalk.bold(lines[state.phase]));
    for (const [id, trust] of Object.entries(state.clusters ?? {})) {
      console.log(`  ${id}  ${summary(trust)}`);
    }
  }
}

const FORGOTTEN = {
  previous:
    'The old key is gone from this profile too. --start begins a new rotation.',
  next: 'The new key that was never handed over is gone from this profile. --start begins a new rotation.',
};

const NOTHING_UNDER_WAY =
  'No rotation of the SSH CA is under way. --start begins one.';

function summary(trust: ClusterTrust): string {
  if (trust.unreachable) return chalk.red(trust.unreachable);
  const parts = [chalk.green(`${trust.done.length} trust it`)];
  if (trust.pending.length)
    parts.push(chalk.yellow(`${trust.pending.length} waiting`));
  if (trust.failed.length) {
    parts.push(
      chalk.red(`${trust.failed.length} failed: ${trust.failed.join(', ')}`),
    );
  }
  return parts.join(', ');
}
