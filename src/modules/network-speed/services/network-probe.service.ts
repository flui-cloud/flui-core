import { Injectable, Logger } from '@nestjs/common';
import { Observable } from 'rxjs';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import {
  LiveSample,
  PROBE_NAMESPACE,
  Place,
  ProbeSpan,
  linkId,
  parseSample,
  probeJob,
  probeJobName,
} from '../utils/live-measure.core';
import { LiveLogService } from './live-log.service';
import { MeasuredPlace, NetworkPlacesService } from './network-places.service';

/** A cluster that takes longer is named as not measuring; the others go on. */
const START_WAIT_MS = 5_000;

/** Names the same programs whichever copy of the API asks for them. */
export interface ProbeRun {
  scope: string;
  startedAt: Date;
  turn: number;
}

@Injectable()
export class NetworkProbeService {
  private readonly logger = new Logger(NetworkProbeService.name);

  constructor(
    private readonly places: NetworkPlacesService,
    private readonly kubernetes: KubernetesService,
    private readonly logs: LiveLogService,
  ) {}

  /** Starts what is not already there. Answers with the places that could not start. */
  async begin(run: ProbeRun, span: ProbeSpan): Promise<string[]> {
    const { places } = await this.places.read(run.scope);
    const failed = await Promise.all(
      sourcesOf(places).map(async ({ place, others }) => {
        const job = probeJob({
          name: jobNameOf(run, place),
          node: place.node,
          span,
          targets: others.map((other) => ({
            link: linkId(place.id, other.id),
            address: other.address!,
            port: other.port,
          })),
        });
        const started = await inTime(this.create(place, job), START_WAIT_MS);
        return started ? null : place.name;
      }),
    );
    return failed.filter((name) => name !== null);
  }

  /** Only reads. */
  async outputs(
    run: ProbeRun,
    until: number,
  ): Promise<Observable<LiveSample>[]> {
    const { places } = await this.places.read(run.scope);
    return sourcesOf(places).map(({ place }) =>
      this.logs.follow(
        {
          kubeconfig: place.kubeconfig,
          namespace: PROBE_NAMESPACE,
          job: jobNameOf(run, place),
          until,
        },
        parseSample,
      ),
    );
  }

  private async create(
    place: MeasuredPlace,
    job: ReturnType<typeof probeJob>,
  ): Promise<boolean> {
    try {
      const { batchApi } = this.kubernetes.getKubeClient(place.kubeconfig);
      await batchApi.createNamespacedJob({
        namespace: job.metadata!.namespace!,
        body: job,
      });
      return true;
    } catch (error: any) {
      if (error?.code === 409 || error?.statusCode === 409) return true;
      this.logger.warn(
        `[network-speed] ${place.name} is not measuring: ${error?.message ?? error}`,
      );
      return false;
    }
  }
}

function jobNameOf(run: ProbeRun, place: Place): string {
  return probeJobName(run.scope, run.startedAt, run.turn, place.id);
}

async function inTime(work: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Who measures, and what: the last place is measured by the ones before it. */
export function sourcesOf<T extends Place>(
  places: T[],
): { place: T; others: T[] }[] {
  return places
    .map((place, i) => ({
      place,
      others: places.slice(i + 1).filter((other) => other.address !== null),
    }))
    .filter(({ place, others }) => place.running && others.length > 0);
}
