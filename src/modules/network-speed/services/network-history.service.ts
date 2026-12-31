import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { lastValueFrom, merge, takeUntil, timer, toArray } from 'rxjs';
import { In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { NetworkSampleEntity } from '../entities/network-sample.entity';
import {
  HISTORY_KEPT_MS,
  HISTORY_PROGRAM_MS,
  HISTORY_ROUNDS,
  HISTORY_SHOWN_MS,
  slotOf,
  summarize,
} from '../utils/network-history.core';
import { CLUSTERS_SCOPE, RUNNING_STATUSES } from './network-places.service';
import { NetworkProbeService } from './network-probe.service';

const LAST_LINES_MS = 5_000;

@Injectable()
export class NetworkHistoryService {
  private readonly logger = new Logger(NetworkHistoryService.name);

  constructor(
    @InjectRepository(NetworkSampleEntity)
    private readonly samples: Repository<NetworkSampleEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly probes: NetworkProbeService,
  ) {}

  /** Newest last. */
  read(scope: string): Promise<NetworkSampleEntity[]> {
    return this.samples.find({
      where: { scope, at: MoreThan(new Date(Date.now() - HISTORY_SHOWN_MS)) },
      order: { at: 'ASC' },
    });
  }

  async sweep(): Promise<void> {
    const at = slotOf(Date.now());
    const clusters = await this.clusters.find({
      where: {
        deletedAt: IsNull(),
        kubeconfigEncrypted: Not(IsNull()),
        status: In(RUNNING_STATUSES),
      },
      select: ['id'],
    });
    for (const scope of [CLUSTERS_SCOPE, ...clusters.map((c) => c.id)]) {
      await this.measure(scope, at).catch((error: any) =>
        this.logger.warn(
          `[network-speed] ${scope} was not measured: ${error?.message ?? error}`,
        ),
      );
    }
    await this.samples.delete({
      at: LessThan(new Date(Date.now() - HISTORY_KEPT_MS)),
    });
  }

  private async measure(scope: string, at: Date): Promise<void> {
    if (await this.samples.existsBy({ scope, at })) return;
    const run = { scope, startedAt: at, turn: 0 };
    const until = Date.now() + HISTORY_PROGRAM_MS;
    await this.probes.begin(run, { rounds: HISTORY_ROUNDS, until });
    const outputs = await this.probes.outputs(run, until + LAST_LINES_MS);
    const read = await lastValueFrom(
      merge(...outputs).pipe(
        takeUntil(timer(until + 2 * LAST_LINES_MS - Date.now())),
        toArray(),
      ),
      { defaultValue: [] },
    );
    const lines = summarize(read);
    if (lines.length === 0) return;
    // Every copy of the API reads the same program: the measure is kept once.
    await this.samples.upsert(
      lines.map((line) => ({ ...line, scope, at })),
      ['scope', 'at', 'link'],
    );
  }
}
