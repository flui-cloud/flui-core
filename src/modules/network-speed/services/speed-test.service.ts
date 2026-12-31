import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { NetworkSpeedTestEntity } from '../entities/network-speed-test.entity';
import { linksOf } from '../utils/live-measure.core';
import { MeasuredPlace, NetworkPlacesService } from './network-places.service';
import { SpeedRunService, WAY_MS } from './speed-run.service';

export const TESTS_A_DAY = 20;
export const PAUSE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Both directions and some room: past this the API that ran it is gone. */
const LOST_AFTER_MS = 2 * WAY_MS + 60_000;
const LATEST = 200;

export interface SpeedTests {
  running: NetworkSpeedTestEntity | null;
  /** The last one that ended, for each link. */
  last: NetworkSpeedTestEntity[];
  leftToday: number;
  /** Milliseconds before another may start. */
  waitMs: number;
}

/** One test at a time on the whole installation, with a pause after it and so many a day. */
@Injectable()
export class SpeedTestService {
  private readonly logger = new Logger(SpeedTestService.name);

  constructor(
    @InjectRepository(NetworkSpeedTestEntity)
    private readonly tests: Repository<NetworkSpeedTestEntity>,
    private readonly places: NetworkPlacesService,
    private readonly runs: SpeedRunService,
  ) {}

  async read(scope: string): Promise<SpeedTests> {
    await this.endLost();
    const [running, ended, today, latest] = await Promise.all([
      this.tests.findOne({ where: { endedAt: IsNull() } }),
      this.tests.find({
        where: { scope, endedAt: Not(IsNull()) },
        order: { startedAt: 'DESC' },
        take: LATEST,
      }),
      this.tests.countBy({
        startedAt: MoreThan(new Date(Date.now() - DAY_MS)),
      }),
      this.tests.findOne({
        where: { endedAt: Not(IsNull()) },
        order: { endedAt: 'DESC' },
      }),
    ]);
    const last = new Map<string, NetworkSpeedTestEntity>();
    for (const test of ended)
      if (!last.has(test.link)) last.set(test.link, test);
    const rested = latest ? Date.now() - latest.endedAt!.getTime() : PAUSE_MS;
    return {
      running,
      last: [...last.values()],
      leftToday: Math.max(0, TESTS_A_DAY - today),
      waitMs: Math.max(0, PAUSE_MS - rested),
    };
  }

  async start(scope: string, link: string): Promise<NetworkSpeedTestEntity> {
    const [from, to] = await this.endsOf(scope, link);
    const { running, leftToday, waitMs } = await this.read(scope);
    if (running) throw new ConflictException('A speed test is already running');
    if (leftToday === 0) {
      throw tooMany(`That was the last of ${TESTS_A_DAY} speed tests in a day`);
    }
    if (waitMs > 0) {
      throw tooMany(
        `Wait ${Math.ceil(waitMs / 1000)} seconds before another speed test`,
      );
    }
    const test = await this.tests
      .save(
        this.tests.create({
          scope,
          link,
          startedAt: new Date(),
          endedAt: null,
        }),
      )
      .catch((error: any) => {
        if (error?.code === '23505') {
          throw new ConflictException('A speed test is already running');
        }
        throw error;
      });
    void this.run(test, from, to);
    return test;
  }

  private async run(
    test: NetworkSpeedTestEntity,
    from: MeasuredPlace,
    to: MeasuredPlace,
  ): Promise<void> {
    const end: Partial<NetworkSpeedTestEntity> = { forth: null, back: null };
    try {
      await this.runs.open([from, to]);
      const ways = [
        { way: 'forth', ends: [from, to] },
        { way: 'back', ends: [to, from] },
      ] as const;
      for (const { way, ends } of ways) {
        const [sender, receiver] = ends;
        const speed = await this.runs.measure(sender, receiver, (now) =>
          this.note(test.id, { [way]: now }),
        );
        end[way] = speed;
        if (speed === null) throw new NothingArrived(sender, receiver);
        await this.tests.update(test.id, { [way]: speed });
      }
    } catch (error: any) {
      this.logger.warn(
        `[network-speed] test failed: ${error?.message ?? error}`,
      );
      end.problem =
        error instanceof NothingArrived
          ? error.message
          : 'Flui could not run the test on these clusters';
    }
    await this.runs.close([from, to]);
    await this.tests
      .update(
        { id: test.id, endedAt: IsNull() },
        { ...end, endedAt: new Date() },
      )
      .catch(() => undefined);
  }

  private note(id: string, now: Partial<NetworkSpeedTestEntity>): void {
    this.tests.update({ id, endedAt: IsNull() }, now).catch(() => undefined);
  }

  private async endLost(): Promise<void> {
    await this.tests.update(
      {
        endedAt: IsNull(),
        startedAt: LessThan(new Date(Date.now() - LOST_AFTER_MS)),
      },
      { endedAt: new Date(), problem: 'Flui restarted during the test' },
    );
  }

  private async endsOf(
    scope: string,
    link: string,
  ): Promise<[MeasuredPlace, MeasuredPlace]> {
    const { places } = await this.places.read(scope);
    const known = linksOf(places).find(({ id }) => id === link);
    if (!known) throw new NotFoundException('There is no such link');
    const ends = [known.from, known.to].map(
      (id) => places.find((place) => place.id === id)!,
    ) as [MeasuredPlace, MeasuredPlace];
    const closed = ends.find((place) => !place.running || !place.address);
    if (closed) {
      throw new ConflictException(
        `${closed.name} cannot be reached from the others`,
      );
    }
    return ends;
  }
}

class NothingArrived extends Error {
  constructor(from: MeasuredPlace, to: MeasuredPlace) {
    super(`The data did not get from ${from.name} to ${to.name}`);
  }
}

function tooMany(message: string): HttpException {
  return new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
}
