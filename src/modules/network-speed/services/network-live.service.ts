import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EMPTY,
  Observable,
  catchError,
  distinctUntilChanged,
  exhaustMap,
  finalize,
  from,
  map,
  merge,
  of,
  share,
  switchMap,
  takeWhile,
  timer,
} from 'rxjs';
import { Repository } from 'typeorm';
import { NetworkLiveSessionEntity } from '../entities/network-live-session.entity';
import {
  LIVE_MS,
  LiveSample,
  TURN_MS,
  turnAt,
  turnEnds,
  turnSpan,
} from '../utils/live-measure.core';
import { NetworkProbeService } from './network-probe.service';

const LOOK_FOR_A_TURN_MS = 3_000;
const HEARTBEAT_MS = 15_000;
/** Whoever is looking asks every turn: after this long nobody is. */
const LEFT_AFTER_MS = 1.5 * TURN_MS;
/** The last lines of a program arrive a little after its turn. */
const LAST_LINES_MS = 5_000;

export interface LiveState {
  /** When measuring stops for good, or null when it is not under way. */
  until: string | null;
  /** How long that is from now: the clock of whoever asks may be wrong. */
  leftMs: number;
  /** When to ask for the next turn, or null after the last one. */
  askAgainInMs: number | null;
  /** Places that could not start measuring, by name. */
  notMeasuring: string[];
}

export type LiveEvent =
  | { type: 'sample'; data: LiveSample }
  | { type: 'over'; data: Record<string, never> }
  | { type: 'heartbeat'; data: Record<string, never> };

const NOT_LIVE: LiveState = {
  until: null,
  leftMs: 0,
  askAgainInMs: null,
  notMeasuring: [],
};

/**
 * Measures while somebody asks for it, one turn at a time. A turn ends by
 * itself and the next one starts only on request, so a page left behind, a
 * closed laptop or an API that stopped all end the traffic within a turn; and
 * no request goes past the end of the click that started it.
 */
@Injectable()
export class NetworkLiveService {
  private readonly streams = new Map<string, Observable<LiveEvent>>();

  constructor(
    @InjectRepository(NetworkLiveSessionEntity)
    private readonly sessions: Repository<NetworkLiveSessionEntity>,
    private readonly probes: NetworkProbeService,
  ) {}

  async state(scope: string): Promise<LiveState> {
    const startedAt = await this.startedAt(scope);
    return startedAt ? stateOf(startedAt, Date.now()) : NOT_LIVE;
  }

  /**
   * The click. Joins what somebody else is looking at without making it longer;
   * what everybody left begins again.
   */
  async start(scope: string): Promise<LiveState> {
    const now = Date.now();
    await this.sessions.query(
      `INSERT INTO "network_live_sessions" ("scope", "startedAt", "askedAt") VALUES ($1, $2, $2)
       ON CONFLICT ("scope") DO UPDATE SET "startedAt" = EXCLUDED."startedAt", "askedAt" = EXCLUDED."askedAt"
       WHERE "network_live_sessions"."startedAt" <= $3 OR "network_live_sessions"."askedAt" <= $4`,
      [
        scope,
        new Date(now),
        new Date(now - LIVE_MS),
        new Date(now - LEFT_AFTER_MS),
      ],
    );
    return this.renew(scope);
  }

  async renew(scope: string): Promise<LiveState> {
    const startedAt = await this.startedAt(scope);
    const now = Date.now();
    const turn = startedAt ? turnAt(startedAt, now) : null;
    if (!startedAt || turn === null) return NOT_LIVE;
    await this.sessions.update({ scope }, { askedAt: new Date(now) });
    const notMeasuring = await this.probes.begin(
      { scope, startedAt, turn },
      turnSpan(startedAt, turn, now),
    );
    return { ...stateOf(startedAt, Date.now()), notMeasuring };
  }

  /** Only reads: opening it again, from any copy of the API, measures nothing more. */
  watch(scope: string): Observable<LiveEvent> {
    const known = this.streams.get(scope);
    if (known) return known;
    const stream = merge(
      this.samples(scope),
      timer(HEARTBEAT_MS, HEARTBEAT_MS).pipe(
        map((): LiveEvent => ({ type: 'heartbeat', data: {} })),
      ),
    ).pipe(
      takeWhile((event) => event.type !== 'over', true),
      finalize(() => this.streams.delete(scope)),
      share(),
    );
    this.streams.set(scope, stream);
    return stream;
  }

  private samples(scope: string): Observable<LiveEvent> {
    return timer(0, LOOK_FOR_A_TURN_MS).pipe(
      exhaustMap(() =>
        from(this.startedAt(scope)).pipe(catchError(() => EMPTY)),
      ),
      map((startedAt) => {
        const turn = startedAt ? turnAt(startedAt, Date.now()) : null;
        return startedAt && turn !== null ? { startedAt, turn } : null;
      }),
      distinctUntilChanged(
        (a, b) =>
          a?.turn === b?.turn &&
          a?.startedAt.getTime() === b?.startedAt.getTime(),
      ),
      switchMap((under) =>
        under
          ? from(
              this.probes.outputs(
                { scope, ...under },
                turnEnds(under.startedAt, under.turn) + LAST_LINES_MS,
              ),
            ).pipe(
              catchError(() => EMPTY),
              switchMap((outputs) => merge(...outputs)),
              map((data): LiveEvent => ({ type: 'sample', data })),
            )
          : of<LiveEvent>({ type: 'over', data: {} }),
      ),
    );
  }

  private async startedAt(scope: string): Promise<Date | null> {
    const session = await this.sessions.findOne({ where: { scope } });
    return session?.startedAt ?? null;
  }
}

export function stateOf(startedAt: Date, now: number): LiveState {
  const turn = turnAt(startedAt, now);
  if (turn === null) return NOT_LIVE;
  const until = startedAt.getTime() + LIVE_MS;
  const next = turnEnds(startedAt, turn);
  return {
    until: new Date(until).toISOString(),
    leftMs: until - now,
    askAgainInMs: next < until ? next - now : null,
    notMeasuring: [],
  };
}
