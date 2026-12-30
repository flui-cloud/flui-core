import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  HOST_LOG_SOURCES,
  LokiQueryService,
} from '../observability/services/loki-query.service';
import { logqlString } from '../observability/utils/logql.util';
import {
  LogSource,
  SSH_UNITS,
  isoOf,
  labelsOf,
  lineOf,
  refusedSignIns,
  selector,
} from './log-line.core';
import { nsOf, rangeOf } from './log-range';
import { LogReachService } from './log-reach.service';
import { SignInsDto, SignInsQueryDto } from './log.dto';
import { signInsOf } from './sign-ins.core';

const LINES = 5_000;
const DAY_MS = 24 * 3_600_000;
const DAYS = 7;

/** Who tried to sign in to a server, and who did: read from what its SSH wrote. */
@Injectable()
export class SignInsService {
  constructor(
    private readonly loki: LokiQueryService,
    private readonly reach: LogReachService,
  ) {}

  async on(
    user: AuthenticatedUser,
    query: SignInsQueryDto,
  ): Promise<SignInsDto> {
    const node = await this.reach.server(user, query.server, query.clusterId);
    if (node === 'refused') {
      throw new ForbiddenException(
        'Only who manages the infrastructure sees who signs in to a server',
      );
    }
    if (!node) throw new NotFoundException('That server is not there');

    const { from, to } = rangeOf(query);
    const server: LogSource = {
      kind: 'server',
      id: node.id,
      name: node.serverName,
      clusterId: node.clusterId,
    };
    const labels = [
      labelsOf('server_id', [node.id]),
      labelsOf('source_type', HOST_LOG_SOURCES),
    ];
    const ssh = selector([...labels, `service=~${logqlString(SSH_UNITS)}`]);
    const range = { startNs: nsOf(from), endNs: nsOf(to), limit: LINES };
    const [refused, accepted, days] = await Promise.all([
      this.loki.streams(refusedSignIns(labels), range),
      this.loki.streams(`${ssh} |~ "Accepted .+ for "`, range),
      this.daysWithRefusals(labels),
    ]);
    const linesOf = (streams: typeof refused) =>
      streams.flatMap(({ stream, values }) =>
        values.map(([ns, raw]) => ({
          at: isoOf(ns),
          text: lineOf(ns, raw, stream, server).text,
        })),
      );
    const all = [linesOf(refused), linesOf(accepted)];
    return {
      server,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      ...signInsOf(all.flat()),
      daysWithRefusals: days,
      partial: all.some((lines) => lines.length >= LINES),
    };
  }

  private async daysWithRefusals(labels: string[]): Promise<number> {
    const now = Date.now();
    const series = await this.loki.series(
      `sum(count_over_time(${refusedSignIns(labels)} [1d]))`,
      {
        startNs: nsOf(now - (DAYS - 1) * DAY_MS),
        endNs: nsOf(now),
        stepSeconds: DAY_MS / 1_000,
      },
    );
    const days = series.flatMap(({ values }) => values);
    return Math.min(DAYS, days.filter(([, n]) => Number(n) > 0).length);
  }
}
