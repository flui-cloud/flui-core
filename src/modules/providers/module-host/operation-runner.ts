import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
  Connection,
  ModuleError,
  ModuleMethods,
  Resource,
  StepResult,
  SteppedMethod,
} from './contract.generated';
import { ModuleCallError } from './module-error';
import { ModuleProcess } from './module-process';

/** What Flui keeps about an operation between calls. */
export interface OperationRecord<M extends SteppedMethod = SteppedMethod> {
  /** Names what is being made, not the try: the same node always has the same key. */
  key: string;
  installation: string;
  provider: string;
  method: M;
  /** Dropped at the end: a server's first script holds secrets. */
  params?: ModuleMethods[M]['params'];
  accountFingerprint: string;
  /** The run that is carrying it on. Absent when nobody is. */
  driver?: string;
  step: number;
  attempt: number;
  bookmark?: StepResult['bookmark'];
  resources: Resource[];
  /** What an earlier run had made and finished. It is in use: never clean it up. */
  before?: Resource[];
  /** When what is not in `before` started being made. */
  startedAt?: string;
  state: StepResult['state'];
  value?: unknown;
  error?: ModuleError;
}

export interface ExpectedPosition {
  step: number;
  attempt: number;
  /** The run that writes. */
  by: string;
}

export interface OperationStore {
  load(
    key: string,
    method: SteppedMethod,
  ): Promise<OperationRecord | undefined>;
  /** Says false, and writes nothing, when the operation is already there. */
  create(record: OperationRecord): Promise<boolean>;
  /**
   * Writes the record only if it still stands at this step and attempt and no
   * other driver holds it, and says whether it did. A driver that was only
   * slow finds out here.
   */
  replace(
    record: OperationRecord,
    expected: ExpectedPosition,
  ): Promise<boolean>;
  /** To call once what the operation made has been deleted. */
  forget(key: string, method: SteppedMethod): Promise<void>;
}

/** For operations that nothing has to pick up later. */
export class MemoryOperationStore implements OperationStore {
  private record?: OperationRecord;

  async load(): Promise<OperationRecord | undefined> {
    return this.record;
  }

  async create(record: OperationRecord): Promise<boolean> {
    this.record = record;
    return true;
  }

  async replace(record: OperationRecord): Promise<boolean> {
    this.record = record;
    return true;
  }

  async forget(): Promise<void> {
    this.record = undefined;
  }
}

export interface RunOptions {
  /**
   * Given when the provider does not say which account this is. A new
   * credential then looks like another account, until what was made is found.
   */
  sameAccount?: (made: Resource[]) => Promise<boolean>;
  onProgress?: (text: string, resources: Resource[]) => void;
  /** Gives up after this many answers lost or refused in a row. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class OperationTakenOverError extends Error {
  constructor(key: string) {
    super(`Another copy of Flui is carrying on ${key}.`);
    this.name = 'OperationTakenOverError';
  }
}

/** Nothing there can be read or deleted with the account connected now. */
export class OtherAccountError extends Error {
  constructor(readonly resources: Resource[]) {
    super(
      'This was started with a different account at the provider. Connect that account to go on.',
    );
    this.name = 'OtherAccountError';
  }
}

/** Carries no parameters: they hold secrets, and errors end up in logs. */
export class OperationFailedError extends Error {
  readonly key: string;
  readonly method: SteppedMethod;
  readonly state: OperationRecord['state'];
  readonly resources: Resource[];
  readonly before: Resource[];
  readonly startedAt?: string;

  constructor(
    message: string,
    record: OperationRecord,
    readonly cause?: ModuleError,
  ) {
    super(message);
    this.name = 'OperationFailedError';
    this.key = record.key;
    this.method = record.method;
    this.state = record.state;
    this.resources = record.resources;
    this.before = record.before ?? [];
    this.startedAt = record.startedAt;
  }

  /** The provider would only say it again: a machine it has no room for is not there a second later. */
  get isFinal(): boolean {
    return (
      !!this.cause && (!this.cause.retryable || this.cause.code === 'capacity')
    );
  }
}

const DEFAULT_MAX_ATTEMPTS = 8;
const MAX_WAIT_MS = 60_000;
/** A provider that fails between one wait and the next is given up on too. */
const FAILURES_WITHOUT_MOVING = 4;

/** Longer than the slowest call and the longest wait together. */
export const DRIVER_LEASE_MS = 180_000;

type Start<M extends SteppedMethod> = Pick<
  OperationRecord<M>,
  | 'key'
  | 'installation'
  | 'provider'
  | 'method'
  | 'params'
  | 'accountFingerprint'
>;

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Drives operations that take several calls, keeping each answer before the next one. */
export class OperationRunner {
  private readonly logger = new Logger(OperationRunner.name);

  constructor(
    private readonly module: Pick<ModuleProcess, 'step'>,
    private readonly store: OperationStore,
  ) {}

  /** Starts an operation, or goes on from where it was left. */
  async run<M extends SteppedMethod>(
    start: Start<M>,
    connection: Connection,
    options: RunOptions = {},
  ): Promise<{ value: ModuleMethods[M]['result']; resources: Resource[] }> {
    const driver = randomUUID();
    let record = await this.open(start, driver, options.sameAccount);
    const sleep = (ms: number) =>
      (options.sleep ?? wait)(Math.min(ms, MAX_WAIT_MS));
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    let failures = 0;
    let sinceItMoved = 0;

    while (record.state === 'running') {
      const claimed = { ...record, driver, attempt: record.attempt + 1 };
      await this.keep(claimed, record, driver);
      record = claimed;

      const answer = await this.ask(record, connection);
      if (answer instanceof ModuleCallError) {
        failures += 1;
        sinceItMoved += 1;
        if (
          !answer.retryable ||
          failures >= maxAttempts ||
          sinceItMoved >= maxAttempts * FAILURES_WITHOUT_MOVING
        ) {
          await this.keep({ ...record, driver: undefined }, record, driver);
          throw new OperationFailedError(
            answer.message,
            record,
            answer.details,
          );
        }
        await sleep(answer.retryAfterMs || backoff(failures));
        continue;
      }

      failures = 0;
      if (!answer.retryAfterMs) sinceItMoved = 0;
      const next = after(record, answer, driver);
      // Only this run needs the value, and a storage key is one.
      await this.keep({ ...next, value: undefined }, record, driver);
      record = next;
      if (answer.progress)
        options.onProgress?.(answer.progress, record.resources);
      if (next.state === 'running' && answer.retryAfterMs) {
        await sleep(answer.retryAfterMs);
      }
    }

    if (record.state === 'failed') {
      throw new OperationFailedError(
        record.error?.message ?? 'The provider could not complete this.',
        record,
        record.error,
      );
    }
    return {
      value: record.value as ModuleMethods[M]['result'],
      resources: record.resources,
    };
  }

  /** One step. A failure is an answer too: the caller decides if it is final. */
  private async ask(
    record: OperationRecord,
    connection: Connection,
  ): Promise<StepResult | ModuleCallError> {
    try {
      const answer = await this.module.step(
        record.method,
        connection,
        record.params as never,
        {
          key: record.key,
          installation: record.installation,
          step: record.step,
          attempt: record.attempt,
          bookmark: record.bookmark,
          resources: record.resources,
        },
      );
      checkAnswer(answer);
      return answer;
    } catch (error) {
      return asCallError(error);
    }
  }

  private async open<M extends SteppedMethod>(
    start: Start<M>,
    driver: string,
    sameAccount?: RunOptions['sameAccount'],
  ): Promise<OperationRecord> {
    const fresh: OperationRecord = {
      ...start,
      step: 1,
      attempt: 0,
      resources: [],
      startedAt: new Date().toISOString(),
      state: 'running',
    };
    let existing = await this.store.load(start.key, start.method);
    if (!existing) {
      if (await this.store.create(fresh)) return fresh;
      existing = await this.store.load(start.key, start.method);
      if (!existing) throw new OperationTakenOverError(start.key);
    }
    if (existing.accountFingerprint !== start.accountFingerprint) {
      existing = await this.moved(existing, start, sameAccount);
    }
    const nothingYet =
      !existing.resources.length &&
      JSON.stringify(existing.params) !== JSON.stringify(start.params);
    return existing.state === 'running' && !nothingYet
      ? existing
      : this.startOver(existing, start, driver);
  }

  /** What an operation of another account is worth in this one. */
  private async moved(
    existing: OperationRecord,
    start: Start<SteppedMethod>,
    sameAccount?: RunOptions['sameAccount'],
  ): Promise<OperationRecord> {
    const { accountFingerprint } = start;
    if (existing.state !== 'done') {
      if (await sameAccount?.(existing.resources)) {
        return { ...existing, accountFingerprint };
      }
      if (existing.resources.length) {
        throw new OtherAccountError(existing.resources);
      }
    }
    if (existing.state === 'running') {
      this.logger.warn(
        `${start.key} was started with another account at ${start.provider} and starts again here. Check that account: something may have been made there.`,
      );
    }
    // What the other account has is not in this one.
    return { ...existing, resources: [], state: 'done' };
  }

  /**
   * An ended operation asked for again runs again: the key names a thing, and
   * the thing may have changed since. So does one that had made nothing and is
   * now asked for with other choices. What it had made goes with it, and it
   * counts as a second attempt, so the module checks what is still there
   * before it creates anything.
   */
  private async startOver<M extends SteppedMethod>(
    ended: OperationRecord,
    start: Start<M>,
    driver: string,
  ): Promise<OperationRecord> {
    const again: OperationRecord = {
      ...start,
      step: ended.step + 1,
      attempt: 1,
      resources: ended.resources,
      before: ended.state === 'done' ? ended.resources : ended.before,
      startedAt:
        (ended.state !== 'done' && ended.startedAt) || new Date().toISOString(),
      state: 'running',
    };
    await this.keep(again, ended, driver);
    return again;
  }

  private async keep(
    record: OperationRecord,
    before: OperationRecord,
    by: string,
  ): Promise<void> {
    const kept = await this.store.replace(record, {
      step: before.step,
      attempt: before.attempt,
      by,
    });
    if (!kept) throw new OperationTakenOverError(record.key);
  }
}

function checkAnswer(answer: StepResult): void {
  if (
    !['running', 'done', 'failed'].includes(answer?.state) ||
    !Array.isArray(answer.resources)
  ) {
    throw new ModuleCallError({
      code: 'internal',
      message: 'The provider module gave an answer Flui cannot use.',
    });
  }
}

/** The record once a step has answered. */
function after(
  record: OperationRecord,
  answer: StepResult,
  driver: string,
): OperationRecord {
  const running = answer.state === 'running';
  return {
    ...record,
    driver: running ? driver : undefined,
    params: running ? record.params : undefined,
    step: record.step + 1,
    attempt: 0,
    bookmark: answer.bookmark,
    resources: answer.resources,
    state: answer.state,
    value: answer.value,
    error: answer.error,
  };
}

function asCallError(error: unknown): ModuleCallError {
  if (error instanceof ModuleCallError) return error;
  return new ModuleCallError({
    code: 'internal',
    message:
      error instanceof Error ? error.message : 'The provider module failed.',
  });
}

function backoff(failures: number): number {
  return Math.min(1_000 * 2 ** (failures - 1), MAX_WAIT_MS);
}
