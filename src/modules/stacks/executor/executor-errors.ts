import { HttpException } from '@nestjs/common';
import {
  STACK_INSTANCE_LEAVING_CODE,
  STACK_INSTANCE_NOT_ISOLATED_CODE,
} from '../stack-errors';

/** Something else is wanted now, or another worker took over: what this one was doing no longer counts. */
export class OutOfDateError extends Error {}

/** Trying again by itself would end the same way. */
export class CannotGoOnError extends Error {
  constructor(
    reason: string,
    readonly component?: string,
  ) {
    super(component ? `"${component}": ${reason}` : reason);
  }
}

/** It may be over at the next look. `cause` is what a program said, for the log only. */
export class TroubleError extends Error {
  constructor(
    reason: string,
    component?: string,
    readonly cause?: unknown,
  ) {
    super(component ? `"${component}": ${reason}` : reason);
  }
}

/** The data of a component may be half changed: only a person can say it is good. */
export class UncertainDataError extends Error {
  /** Only what happened, for when the data is not kept and nobody can look at it. */
  what: string;

  constructor(
    readonly component: string,
    reason: string,
  ) {
    super(
      `"${component}" is not running. ${sentence(reason)} It may have changed its data before it stopped, so Flui keeps it stopped and does not start it again by itself. Look at the data, then try again and confirm that it is good, or remove this copy.`,
    );
    this.what = `"${component}" is not running. ${sentence(reason)}`;
  }
}

/** A step on the data ended badly, or nobody can tell how it ended. The words are its own. */
export class StepFailedError extends UncertainDataError {
  constructor(component: string, reason: string, what = reason) {
    super(component, reason);
    this.message = `"${component}": ${reason}`;
    this.what = `"${component}": ${what}`;
  }
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

const NOT_STARTED = 'It did not start. Its releases have the details.';

/**
 * Why a release did not work, in words for people. What is stored on it may be
 * what the cluster answered, and that is for the log.
 */
export function whyNotReleased(message: string | null | undefined): string {
  if (!message) return NOT_STARTED;
  // The network rules of the instance are not in force: written for people already.
  if (message.startsWith('It was not started because')) return message;
  const [, downloading] =
    /^Timeout waiting for \S+ to be ready after [^:]+: (.+)$/s.exec(message) ??
    [];
  if (downloading) return downloading;
  if (message.startsWith('Timeout waiting for ')) {
    return 'It was not ready in time. Its log may say why.';
  }
  const [, refusal] = /^\S+\/\S+ cannot start: (.+)$/s.exec(message) ?? [];
  if (!refusal) return NOT_STARTED;
  // A limit that was reached is put in words where it is found; anything else is as it came.
  return /ask for less/i.test(refusal)
    ? refusal
    : 'The cluster refused to start it. Its releases have the details.';
}

const OWN = [OutOfDateError, CannotGoOnError, UncertainDataError, TroubleError];

/**
 * A refusal is an answer, and asking again gets the same one. Anything else,
 * a cluster that does not reply first of all, may be over in a minute.
 */
export function ofComponent(error: unknown, component?: string): Error {
  if (OWN.some((known) => error instanceof known)) return error as Error;
  if (!(error instanceof HttpException) || error.getStatus() >= 500) {
    return new TroubleError(
      'Something Flui needs for it did not answer as expected.',
      component,
      error,
    );
  }
  const { code } = error.getResponse() as { code?: string };
  // Also the answer while the servers cannot be asked: nothing starts, and the next look may tell.
  if (code === STACK_INSTANCE_NOT_ISOLATED_CODE) {
    return new TroubleError(error.message, component);
  }
  return code === STACK_INSTANCE_LEAVING_CODE
    ? new OutOfDateError(error.message)
    : new CannotGoOnError(error.message, component);
}
