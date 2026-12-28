import { Injectable } from '@nestjs/common';
import type { Observation } from '../action-cycle/commands/command-observer.service';
import type { OutcomeProbe } from '../action-cycle/commands/outcome-probe';
import { RegistryModeService } from './services/registry-mode.service';

/** The registry is switched on before it runs. */
@Injectable()
export class RegistryReadyProbe implements OutcomeProbe {
  constructor(private readonly modes: RegistryModeService) {}

  async look(): Promise<Observation> {
    const now = await this.modes.status();
    const observed = { mode: now.mode, ready: now.ready };
    if (now.mode !== 'flui') {
      return {
        state: 'failed',
        reason: 'switched_back',
        observed,
        says: 'The registry was switched off again before it was ready.',
      };
    }
    return now.ready
      ? {
          state: 'succeeded',
          observed,
          says: 'The registry is running, and new builds use it.',
        }
      : {
          state: 'waiting',
          observed,
          says: `The registry is starting${now.detail ? `: ${now.detail}` : '.'}`,
        };
  }
}
