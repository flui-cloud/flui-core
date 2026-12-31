import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { V1Job } from '@kubernetes/client-node';
import { lastValueFrom, map, takeUntil, tap, timer } from 'rxjs';
import { ingressAddresses } from '../../dns/utils/ingress-addresses.core';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { KUBE_REQUEST_TIMEOUT_MS } from '../../infrastructure/shared/utils/kube-request-timeout.util';
import {
  DIRECTION_MS,
  SPEED_NAMESPACE,
  SPEED_NAMESPACE_LABELS,
  SPEED_PORT,
  megabits,
  parseStep,
  receiveJob,
  sendJob,
} from '../utils/speed-programs.core';
import { speedIngress, speedService } from '../utils/speed-route.core';
import { LiveLogService } from './live-log.service';
import { MeasuredPlace } from './network-places.service';

const LOOK_AGAIN_MS = 1_000;
const LAST_LINES_MS = 3_000;
/** The longest one way can take, with a cluster that hardly answers. */
export const WAY_MS =
  DIRECTION_MS + 2 * LAST_LINES_MS + 2 * KUBE_REQUEST_TIMEOUT_MS;

/** Moves a fixed amount of noise from one place to another and tells how fast it went. */
@Injectable()
export class SpeedRunService {
  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly logs: LiveLogService,
  ) {}

  async open(places: MeasuredPlace[]): Promise<void> {
    await Promise.all(
      kubeconfigsOf(places).map((kubeconfig) =>
        this.kubernetes.ensureNamespaceExists(
          kubeconfig,
          SPEED_NAMESPACE,
          SPEED_NAMESPACE_LABELS,
        ),
      ),
    );
  }

  /** Leaves nothing in the clusters. After a crash the next test does it. */
  async close(places: MeasuredPlace[]): Promise<void> {
    await Promise.all(
      kubeconfigsOf(places).map((kubeconfig) =>
        this.kubernetes
          .deleteNamespace(kubeconfig, SPEED_NAMESPACE)
          .catch(() => undefined),
      ),
    );
  }

  /** Null when it did not all arrive. */
  async measure(
    from: MeasuredPlace,
    to: MeasuredPlace,
    say: (megabitsNow: number) => void,
  ): Promise<number | null> {
    const until = Date.now() + DIRECTION_MS;
    const id = randomBytes(6).toString('hex');
    const token = randomBytes(24).toString('hex');
    const host = `speed-${id}.flui.invalid`;
    const names = {
      send: `flui-speed-${id}-send`,
      receive: `flui-speed-${id}`,
    };
    try {
      const sender = await this.create(
        from,
        sendJob({
          name: names.send,
          node: await this.serverOf(from),
          token,
          until,
        }),
      );
      const where = from.node
        ? await this.podAddress(from, names.send, until)
        : await this.webAddress(from, sender, host, token);
      await this.create(
        to,
        receiveJob({
          name: names.receive,
          node: await this.serverOf(to),
          token,
          until,
          host,
          ...where,
        }),
      );
      const last = await lastValueFrom(
        this.logs
          .follow(
            {
              kubeconfig: to.kubeconfig,
              namespace: SPEED_NAMESPACE,
              job: names.receive,
              until: until + LAST_LINES_MS,
            },
            parseStep,
          )
          .pipe(
            takeUntil(timer(until + 2 * LAST_LINES_MS - Date.now())),
            map((step) => ({ done: step.done, speed: megabits(step) })),
            tap(({ speed }) => speed !== null && say(speed)),
          ),
        { defaultValue: null },
      );
      return last?.done ? last.speed : null;
    } finally {
      await Promise.all([
        this.remove(from, names.send),
        this.remove(to, names.receive),
      ]);
    }
  }

  /** The server that answers at the address, so that no other link is measured with this one. */
  private async serverOf(place: MeasuredPlace): Promise<string | null> {
    if (place.node) return place.node;
    const nodes = await this.kubernetes
      .listIngressNodeStates(place.kubeconfig)
      .catch(() => []);
    const node = nodes.find((n) =>
      ingressAddresses([n], place.servers ?? []).includes(place.address!),
    );
    return node?.name ?? null;
  }

  private create(place: MeasuredPlace, body: V1Job): Promise<V1Job> {
    return this.kubernetes
      .getKubeClient(place.kubeconfig)
      .batchApi.createNamespacedJob({ namespace: SPEED_NAMESPACE, body });
  }

  /** The way in of any application of that cluster, open to one name and one path. */
  private async webAddress(
    place: MeasuredPlace,
    sender: V1Job,
    host: string,
    token: string,
  ) {
    const { coreApi, networkingApi } = this.kubernetes.getKubeClient(
      place.kubeconfig,
    );
    const namespace = SPEED_NAMESPACE;
    await coreApi.createNamespacedService({
      namespace,
      body: speedService(sender),
    });
    await networkingApi.createNamespacedIngress({
      namespace,
      body: speedIngress(sender, host, token),
    });
    return { address: place.address!, port: place.port, secure: true };
  }

  private async podAddress(place: MeasuredPlace, job: string, until: number) {
    const { coreApi } = this.kubernetes.getKubeClient(place.kubeconfig);
    while (Date.now() < until) {
      const pods = await coreApi.listNamespacedPod({
        namespace: SPEED_NAMESPACE,
        labelSelector: `job-name=${job}`,
      });
      const address = pods.items?.[0]?.status?.podIP;
      if (address) return { address, port: SPEED_PORT, secure: false };
      await new Promise((again) => setTimeout(again, LOOK_AGAIN_MS));
    }
    throw new Error(`${place.name} did not start sending in time`);
  }

  /** What belongs to the program goes with it. The cluster removes what this cannot reach. */
  private async remove(place: MeasuredPlace, name: string): Promise<void> {
    await this.kubernetes
      .getKubeClient(place.kubeconfig)
      .batchApi.deleteNamespacedJob({
        name,
        namespace: SPEED_NAMESPACE,
        propagationPolicy: 'Background',
      })
      .catch(() => undefined);
  }
}

const kubeconfigsOf = (places: MeasuredPlace[]) => [
  ...new Set(places.map((place) => place.kubeconfig)),
];
