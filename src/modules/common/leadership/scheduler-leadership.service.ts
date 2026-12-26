import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { DataSource, QueryRunner } from 'typeorm';

/** The advisory lock every copy of the API competes for: Flui's own keyspace, then "scheduler". */
const LOCK_CLASS = 0x464c5549;
const LOCK_OBJECT = 1;

const POLL_MS = Number(process.env.FLUI_LEADERSHIP_POLL_MS) || 5000;
const DRAIN_MS = Number(process.env.FLUI_SCHEDULER_DRAIN_MS) || 25_000;

/**
 * Prefix for a job that keeps this copy's own memory up to date rather than
 * doing shared work: it runs on every copy, leader or not.
 */
export const LOCAL_JOB = 'local:';

/**
 * Exactly one copy of the API runs the scheduled work.
 *
 * Every `@Cron` would otherwise fire on every copy at the same second: two
 * backups for one policy, two waiting-list mails, two nodes bought for one
 * shortage. The copy holding a session-level Postgres advisory lock is the
 * leader and keeps the jobs running; the others stop theirs. The lock lives
 * on a connection of its own, so it goes with the copy: when that copy stops
 * or loses the database, another one takes over within a poll. On shutdown it
 * keeps the lock until the runs already started have finished, for a while,
 * so the next leader never starts the same work beside them. It does so before
 * the HTTP server closes, which can wait a long time on an open connection.
 */
@Injectable()
export class SchedulerLeadershipService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(SchedulerLeadershipService.name);
  private runner: QueryRunner | null = null;
  private leader = false;
  private timer: NodeJS.Timeout | null = null;
  private checking = false;
  private stopping = false;
  private readonly listeners = new Set<(leader: boolean) => void>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly tracked = new WeakSet<object>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly registry: SchedulerRegistry,
  ) {}

  isLeader(): boolean {
    return this.leader;
  }

  /** Called on every change, and once at once with the current state. */
  onChange(listener: (leader: boolean) => void): () => void {
    this.listeners.add(listener);
    listener(this.leader);
    return () => this.listeners.delete(listener);
  }

  async onApplicationBootstrap(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    await this.check();
    this.timer = setInterval(() => void this.check(), POLL_MS);
    this.timer.unref();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.setLeader(false);
    this.applyToJobs();
    await this.drain();
    await this.release();
  }

  /** Waits for the runs in flight, bounded so a stuck one cannot hold the shutdown. */
  async drain(timeoutMs = DRAIN_MS): Promise<void> {
    if (this.inFlight.size === 0) return;
    this.logger.log(
      `Waiting up to ${Math.round(timeoutMs / 1000)}s for ${this.inFlight.size} scheduled run(s) to finish`,
    );
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      Promise.all([...this.inFlight]).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!finished) {
      this.logger.warn(
        `${this.inFlight.size} scheduled run(s) still going after ${Math.round(timeoutMs / 1000)}s; letting the lock go anyway`,
      );
    }
  }

  /** Takes the lock if it is free, confirms it is still held, and makes the jobs agree. */
  async check(): Promise<void> {
    if (this.checking || this.stopping) return;
    this.checking = true;
    try {
      const held = await this.holdsLock();
      if (this.stopping) return;
      this.setLeader(held);
    } catch (error) {
      this.logger.warn(
        `Lost the database while checking who runs the scheduled work: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.setLeader(false);
      await this.release();
    } finally {
      if (!this.stopping) this.applyToJobs();
      this.checking = false;
    }
  }

  private async holdsLock(): Promise<boolean> {
    if (!this.runner || this.runner.isReleased) {
      this.runner = this.dataSource.createQueryRunner();
      await this.runner.connect();
    }
    if (this.leader) {
      const held = await this.runner.query(
        `SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid()
            AND classid = $1 AND objid = $2 AND objsubid = 2 AND granted`,
        [LOCK_CLASS, LOCK_OBJECT],
      );
      return held.length > 0;
    }
    const [row] = await this.runner.query(
      'SELECT pg_try_advisory_lock($1, $2) AS held',
      [LOCK_CLASS, LOCK_OBJECT],
    );
    return row?.held === true;
  }

  private setLeader(leader: boolean): void {
    if (leader === this.leader) return;
    this.leader = leader;
    this.logger.log(
      leader
        ? 'This copy of the API now runs the scheduled work'
        : 'This copy of the API no longer runs the scheduled work',
    );
    for (const listener of this.listeners) listener(leader);
  }

  private applyToJobs(): void {
    for (const [name, job] of this.registry.getCronJobs()) {
      if (name.startsWith(LOCAL_JOB)) continue;
      this.trackRuns(job);
      if (this.leader && !job.isActive) job.start();
      if (!this.leader && job.isActive) job.stop();
    }
  }

  /**
   * The cron library fires a job without awaiting it, so a run is only seen by
   * wrapping the job's callbacks; `_callbacks` is its internal list.
   */
  private trackRuns(job: object): void {
    if (this.tracked.has(job)) return;
    const callbacks = (job as { _callbacks?: unknown })._callbacks;
    if (!Array.isArray(callbacks)) return;
    this.tracked.add(job);
    callbacks.forEach((callback: (...args: unknown[]) => unknown, i) => {
      callbacks[i] = this.tracking(callback);
    });
  }

  private tracking(
    callback: (...args: unknown[]) => unknown,
  ): (...args: unknown[]) => unknown {
    const inFlight = this.inFlight;
    return function (this: unknown, ...args: unknown[]) {
      const result = callback.apply(this, args);
      if (result instanceof Promise) {
        const settled = result.then(
          () => undefined,
          () => undefined,
        );
        inFlight.add(settled);
        void settled.then(() => inFlight.delete(settled));
      }
      return result;
    };
  }

  /**
   * A released connection goes back to the pool still holding a session lock,
   * which would keep every copy from leading: the lock is let go first.
   */
  private async release(): Promise<void> {
    const runner = this.runner;
    this.runner = null;
    if (!runner || runner.isReleased) return;
    await runner
      .query('SELECT pg_advisory_unlock($1, $2)', [LOCK_CLASS, LOCK_OBJECT])
      .catch(() => undefined);
    await runner.release().catch(() => undefined);
  }
}
