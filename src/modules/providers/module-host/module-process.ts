import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import {
  CONTRACT_VERSION,
  Connection,
  Hello,
  ImmediateMethod,
  ModuleError,
  ModuleMethods,
  Operation,
  StepResult,
  SteppedMethod,
} from './contract.generated';
import { ModuleCallError } from './module-error';

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const ANSWER_MARGIN_MS = 5_000;
const CLOSE_GRACE_MS = 5_000;
const HELLO_TIMEOUT_MS = 10_000;

export interface ModuleProcessOptions {
  provider: string;
  /** What a person calls it, for the messages they read. */
  name?: string;
  path: string;
  /** Ends the process after this long without a call. */
  idleMs?: number;
  /** Runs the module as another user, so it cannot read what the API can. */
  uid?: number;
  gid?: number;
  onLog?: (line: string) => void;
}

interface Pending {
  child: ChildProcessWithoutNullStreams;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface Answer {
  id?: string;
  result?: unknown;
  error?: ModuleError;
}

/**
 * What a module is given besides its input: nothing of Flui's environment.
 * Windows cannot open a connection without SYSTEMROOT.
 */
export function moduleSurroundings(as: { uid?: number; gid?: number }) {
  const windows = process.platform === 'win32';
  return {
    env: windows ? { SYSTEMROOT: process.env.SYSTEMROOT } : {},
    cwd: windows ? undefined : '/',
    uid: as.uid,
    gid: as.gid,
    windowsHide: true,
  };
}

/** One running provider module. It starts at the first call and again after it ends. */
export class ModuleProcess {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<Hello>;
  private readonly pending = new Map<string, Pending>();
  private counter = 0;
  private idle?: NodeJS.Timeout;

  constructor(private readonly options: ModuleProcessOptions) {}

  call<M extends ImmediateMethod>(
    method: M,
    connection: Connection | undefined,
    params: ModuleMethods[M]['params'],
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<ModuleMethods[M]['result']> {
    return this.send(method, { connection, params }, timeoutMs) as Promise<
      ModuleMethods[M]['result']
    >;
  }

  /** One call of an operation that takes several. */
  step<M extends SteppedMethod>(
    method: M,
    connection: Connection,
    params: ModuleMethods[M]['params'],
    operation: Operation,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<StepResult> {
    return this.send(
      method,
      { connection, params, operation },
      timeoutMs,
    ) as Promise<StepResult>;
  }

  hello(): Promise<Hello> {
    this.ready ??= this.start();
    return this.ready;
  }

  /** Asks the module to end, and stops it if it does not. */
  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    // A call made from here on starts another process.
    this.child = undefined;
    this.ready = undefined;
    await new Promise<void>((done) => {
      const force = setTimeout(() => child.kill('SIGKILL'), CLOSE_GRACE_MS);
      child.once('close', () => {
        clearTimeout(force);
        done();
      });
      child.stdin.end();
    });
  }

  private async start(): Promise<Hello> {
    const { provider, name = provider, path, uid, gid } = this.options;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(path, ['serve'], {
        ...moduleSurroundings({ uid, gid }),
        stdio: 'pipe',
      });
    } catch {
      this.ready = undefined;
      throw ModuleCallError.unusable(name);
    }
    this.child = child;
    child.on('error', () => {
      if (child.pid === undefined) {
        this.ended(child, ModuleCallError.unusable(name));
      }
    });
    child.on('close', () => this.ended(child));
    child.stdin.on('error', () => undefined);
    this.readLines(child, child.stdout, (line) => this.receive(child, line));
    this.readLines(child, child.stderr, (line) => this.options.onLog?.(line));
    const hello = (await this.write(
      'hello',
      { params: { contracts: [CONTRACT_VERSION] } },
      HELLO_TIMEOUT_MS,
    )) as Hello;
    if (hello.provider !== provider || hello.contract !== CONTRACT_VERSION) {
      child.kill('SIGKILL');
      throw ModuleCallError.unusable(name);
    }
    return hello;
  }

  private readLines(
    child: ChildProcessWithoutNullStreams,
    stream: NodeJS.ReadableStream,
    onLine: (line: string) => void,
  ): void {
    let parts: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      let from = 0;
      for (
        let end = chunk.indexOf(10);
        end !== -1;
        end = chunk.indexOf(10, from)
      ) {
        parts.push(chunk.subarray(from, end));
        onLine(Buffer.concat(parts).toString('utf8'));
        parts = [];
        size = 0;
        from = end + 1;
      }
      parts.push(chunk.subarray(from));
      size += chunk.length - from;
      if (size > MAX_LINE_BYTES) child.kill('SIGKILL');
    });
  }

  private async send(
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    await this.hello();
    return this.write(method, body, timeoutMs);
  }

  private write(
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.child;
    if (!child) {
      return Promise.reject(
        ModuleCallError.ended(this.options.name ?? this.options.provider),
      );
    }
    clearTimeout(this.idle);
    const id = String(++this.counter);
    return new Promise((resolve, reject) => {
      // The module answers `timeout` by itself; past that it is stuck.
      const timer = setTimeout(
        () => child.kill('SIGKILL'),
        timeoutMs + ANSWER_MARGIN_MS,
      );
      this.pending.set(id, { child, resolve, reject, timer });
      holdOpen(child, true);
      child.stdin.write(
        `${JSON.stringify({ id, method, timeoutMs, ...body })}\n`,
      );
    });
  }

  private receive(child: ChildProcessWithoutNullStreams, line: string): void {
    let answer: Answer | null;
    try {
      answer = JSON.parse(line) as Answer;
    } catch {
      answer = null;
    }
    if (!answer || typeof answer !== 'object') {
      child.kill('SIGKILL');
      return;
    }
    const waiting = this.pending.get(answer.id ?? '');
    if (!waiting) return;
    this.pending.delete(answer.id ?? '');
    clearTimeout(waiting.timer);
    if (answer.error) waiting.reject(ModuleCallError.from(answer.error));
    else waiting.resolve(answer.result);
    this.restWhenIdle();
  }

  private restWhenIdle(): void {
    if (this.pending.size) return;
    if (this.child) holdOpen(this.child, false);
    if (!this.options.idleMs) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.close(), this.options.idleMs);
    this.idle.unref();
  }

  private ended(
    child: ChildProcessWithoutNullStreams,
    why = ModuleCallError.ended(this.options.name ?? this.options.provider),
  ): void {
    if (this.child === child) {
      this.child = undefined;
      this.ready = undefined;
      clearTimeout(this.idle);
    }
    for (const [id, waiting] of this.pending) {
      if (waiting.child !== child) continue;
      this.pending.delete(id);
      clearTimeout(waiting.timer);
      waiting.reject(why);
    }
  }
}

/** A module waiting for the next call must not keep a finished command open. */
function holdOpen(child: ChildProcessWithoutNullStreams, on: boolean): void {
  const handles = [child, child.stdin, child.stdout, child.stderr];
  for (const handle of handles as unknown as Socket[]) {
    if (on) handle.ref?.();
    else handle.unref?.();
  }
}
