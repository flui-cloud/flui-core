import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { Injectable } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { Observable } from 'rxjs';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import {
  LiveSample,
  PROBE_NAMESPACE,
  parseSample,
} from '../utils/live-measure.core';

const LOOK_AGAIN_MS = 1_000;

export interface ProgramOutput {
  kubeconfig: string;
  job: string;
  /** When to stop looking for it. */
  until: number;
}

/** What a measuring program prints, while it prints it. Reading starts nothing. */
@Injectable()
export class LiveLogService {
  constructor(private readonly kubernetes: KubernetesService) {}

  follow(program: ProgramOutput): Observable<LiveSample> {
    return new Observable<LiveSample>((reader) => {
      const stop = new AbortController();
      void this.read(program, stop.signal, (sample) => reader.next(sample))
        .catch(() => undefined)
        .finally(() => reader.complete());
      return () => stop.abort();
    });
  }

  private async read(
    program: ProgramOutput,
    stop: AbortSignal,
    say: (sample: LiveSample) => void,
  ): Promise<void> {
    const { coreApi } = this.kubernetes.getKubeClient(program.kubeconfig);
    let since: string | undefined;
    while (!stop.aborted && Date.now() < program.until) {
      const pods = await coreApi
        .listNamespacedPod({
          namespace: PROBE_NAMESPACE,
          labelSelector: `job-name=${program.job}`,
        })
        .catch(() => null);
      const pod = pods?.items?.[0];
      const phase = pod?.status?.phase;
      if (pod?.metadata?.name && phase && phase !== 'Pending') {
        since = await this.lines(
          program.kubeconfig,
          pod.metadata.name,
          since,
          program.until,
          stop,
          say,
        ).catch(() => since);
        if (phase !== 'Running') return;
      }
      await new Promise((again) => setTimeout(again, LOOK_AGAIN_MS));
    }
  }

  /** Resolves when the output ends, with the time of the last line read. */
  private async lines(
    kubeconfig: string,
    pod: string,
    since: string | undefined,
    until: number,
    stop: AbortSignal,
    say: (sample: LiveSample) => void,
  ): Promise<string | undefined> {
    const output = new PassThrough();
    const request = await new k8s.Log(
      this.kubernetes.makeKubeConfig(kubeconfig),
    ).log(PROBE_NAMESPACE, pod, 'measure', output, {
      follow: true,
      timestamps: true,
      ...(since ? { sinceTime: since } : {}),
    });
    const end = () => {
      request.abort();
      output.end();
    };
    stop.addEventListener('abort', end, { once: true });
    // A connection that dropped does not always say so: the reading ends anyway.
    const late = setTimeout(end, Math.max(0, until - Date.now()));
    if (stop.aborted) end();
    let last = since;
    try {
      for await (const line of createInterface({ input: output })) {
        const cut = line.indexOf(' ');
        const at = line.slice(0, cut);
        if (last && at <= last) continue;
        const sample = parseSample(line.slice(cut + 1));
        if (!sample) continue;
        last = at;
        say({ ...sample, at });
      }
    } finally {
      clearTimeout(late);
      stop.removeEventListener('abort', end);
      end();
    }
    return last;
  }
}
