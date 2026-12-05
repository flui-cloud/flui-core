import { BadRequestException } from '@nestjs/common';
import { TrialChangeError } from './sandbox-trial.rules';

/** A rule the change broke, said to the caller as a 400 with its own code. */
export function asTrialRequest<T>(change: () => T): T {
  try {
    return change();
  } catch (error) {
    if (error instanceof TrialChangeError) {
      throw new BadRequestException({
        code: error.code,
        message: error.message,
      });
    }
    throw error;
  }
}

export function trialsOff(): BadRequestException {
  return new BadRequestException({
    code: 'TRIALS_OFF',
    message:
      'Trials are off on this installation: the demo is disabled, or SANDBOX_TRIAL_DAYS is 0.',
  });
}
