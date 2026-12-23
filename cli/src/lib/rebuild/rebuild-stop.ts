import { fluiCommand } from '../flui-command';
import { ProfileManager } from '../profile-manager';
import type { RebuildRecord, RebuildStepId } from './rebuild-record';

export interface RebuildStop {
  index: number;
  stepId: RebuildStepId;
  /** The rebuild command, named for the right profile. */
  resume: string;
  /** The step's own command, named for the right profile. */
  byHand: string;
  roomOnly: boolean;
}

/** What to tell a person when a step of the rebuild did not finish: one way on. */
export function stopLines(stop: RebuildStop): string[] {
  if (stop.roomOnly) {
    return [
      'The new control cluster does not have room for the applications, not even for the memory they set aside.',
      `Give the installation a larger server or a worker, then run: ${stop.resume}`,
      `Or go on as it is: ${stop.resume} --force. What does not fit waits for room, and an application may be stopped for memory.`,
    ];
  }
  if (stop.stepId === 'login') {
    return [
      'The sign-in in the browser was not finished.',
      `Run ${stop.resume} again: it goes on from step ${stop.index}, the sign-in.`,
    ];
  }
  return [
    `Step ${stop.index} did not finish. Once the reason above is dealt with, run ${stop.resume}: it goes on from step ${stop.index}.`,
    `By hand: ${stop.byHand}`,
  ];
}

/** The lost installation's own profile removes what is left of it, when this computer still has it. */
export function leftoverAdvice(record: RebuildRecord): string {
  const lost = record.steps.open?.facts?.keyProfile;
  const rebuilt = record.steps.create?.facts?.profile;
  if (lost && lost !== rebuilt && ProfileManager.profileExists(lost)) {
    return `What is left of the lost installation (its servers, if any survived) is removed with: ${fluiCommand('env destroy', lost)}`;
  }
  return 'What is left of the lost installation (its servers, if any survived) is removed with `flui env destroy` from its own profile.';
}
