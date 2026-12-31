import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { Injectable } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { Observable } from 'rxjs';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';

const LOOK_AGAIN_MS = 1_000;

export interface ProgramOutput {
  kubeconfig: string;
  namespace: string;
  job: string;
  /** When to stop looking for it. */
  until: number;
}

/** What a line of the program says, or null when it says nothing of use. */
type Read<T> = (line: string) => T | null;
export type Timed<T> = T & { at: string };

/** What a measuring program prints, while it prints it. Reading starts nothing. */
@Injectable()
export class LiveLogService {
  constructor(private readonly kubernetes: KubernetesService) {}

  follow<T extends object>(
    program: ProgramOutput,
    parse: Read<T>,
  ): Observable<Timed<T>> {
    return new Observable<Timed<T>>((reader) => {
      const stop = new AbortController();
      void this.read(program, parse, stop.signal, (said) => reader.next(said))
        .catch(() => undefined)
        .finally(() => reader.complete());
      return () => stop.abort();
    });
  }

  private async read<T extends object>(
    program: ProgramOutput,
    parse: Read<T>,
    stop: AbortSignal,
    say: (said: Timed<T>) => void,
  ): Promise<void> {
    const { coreApi } = this.kubernetes.getKubeClient(program.kubeconfig);
    let since: string | undefined;
    while (!stop.aborted && Date.now() < program.until) {
      const pods = await coreApi
        .listNamespacedPod({
          namespace: program.namespace,
          labelSelector: `job-name=${program.job}`,
        })
        .catch(() => null);
      const pod = pods?.items?.[0];
      const phase = pod?.status?.phase;
      if (pod?.metadata?.name && phase && phase !== 'Pending') {
        since = await this.lines(
          program,
          pod.metadata.name,
          since,
          parse,
          stop,
          say,
        ).catch(() => since);
        if (phase !== 'Running') return;
      }
      await new Promise((again) => setTimeout(again, LOOK_AGAIN_MS));
    }
  }

  /** Resolves when the output ends, with the time of the last line read. */
  private async lines<T extends object>(
    program: ProgramOutput,
    pod: string,
    since: string | undefined,
    parse: Read<T>,
    stop: AbortSignal,
    say: (said: Timed<T>) => void,
  ): Promise<string | undefined> {
    const output = new PassThrough();
    const request = await new k8s.Log(
      this.kubernetes.makeKubeConfig(program.kubeconfig),
    ).log(program.namespace, pod, 'measure', output, {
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
    const late = setTimeout(end, Math.max(0, program.until - Date.now()));
    if (stop.aborted) end();
    let last = since;
    try {
      for await (const line of createInterface({ input: output })) {
        const cut = line.indexOf(' ');
        const at = line.slice(0, cut);
        if (last && at <= last) continue;
        const said = parse(line.slice(cut + 1));
        if (!said) continue;
        last = at;
        say({ ...said, at });
      }
    } finally {
      clearTimeout(late);
      stop.removeEventListener('abort', end);
      end();
    }
    return last;
  }
}
