import { Injectable, Logger } from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { KOPIA_IMAGE } from '../../backups/utils/kopia-repository.util';
import { kopiaJobPlacement } from '../../backups/utils/kopia-job.manifest';

const POLL_MS = 5_000;
const DEADLINE_MS = 10 * 60_000;

export function copyImageWarmupName(appId: string): string {
  return `flui-copy-image-${appId.slice(0, 8)}`;
}

/**
 * Every node the restore could land on, placed exactly as the restore Job is:
 * a claim on local storage is bound where its first pod runs, so which node
 * that is cannot be known ahead.
 */
export function buildCopyImageWarmup(args: {
  name: string;
  namespace: string;
  appId: string;
  nodeName?: string;
}): Record<string, unknown> {
  const labels = {
    app: args.name,
    'app.kubernetes.io/managed-by': 'flui',
    'flui.cloud/copy-image-for': args.appId,
  };
  return {
    apiVersion: 'apps/v1',
    kind: 'DaemonSet',
    metadata: { name: args.name, namespace: args.namespace, labels },
    spec: {
      selector: { matchLabels: { app: args.name } },
      template: {
        metadata: { labels },
        spec: {
          ...kopiaJobPlacement(args.nodeName),
          terminationGracePeriodSeconds: 0,
          containers: [
            {
              name: 'pull',
              image: KOPIA_IMAGE,
              command: ['/bin/sh', '-c', 'sleep 3600'],
              resources: {
                requests: { cpu: '5m', memory: '8Mi' },
                limits: { cpu: '20m', memory: '32Mi' },
              },
            },
          ],
        },
      },
    },
  };
}

export function everyNodeHasIt(status: any): boolean {
  const desired = Number(status?.desiredNumberScheduled ?? 0);
  return desired > 0 && Number(status?.numberReady ?? 0) >= desired;
}

/**
 * Downloads the volume copy's image on the destination while the source still
 * serves. Restoring is the first thing on a cluster to need it, so otherwise
 * the download happens inside the stop.
 */
@Injectable()
export class CopyImageWarmupService {
  private readonly logger = new Logger(CopyImageWarmupService.name);

  constructor(private readonly k8s: KubernetesService) {}

  async warm(args: {
    kubeconfig: string;
    namespace: string;
    appId: string;
    nodeName?: string;
  }): Promise<boolean> {
    const name = copyImageWarmupName(args.appId);
    try {
      await this.k8s.applyManifest(
        args.kubeconfig,
        JSON.stringify(buildCopyImageWarmup({ ...args, name })),
      );
      return await this.untilEveryNode(args.kubeconfig, args.namespace, name);
    } catch (err) {
      this.logger.warn(
        `[app-migration] copy image not downloaded ahead in ${args.namespace}: ${(err as Error).message}; the restore downloads it`,
      );
      return false;
    } finally {
      await this.k8s
        .deleteObject(
          args.kubeconfig,
          'apps/v1',
          'DaemonSet',
          name,
          args.namespace,
        )
        .catch(() => undefined);
    }
  }

  private async untilEveryNode(
    kubeconfig: string,
    namespace: string,
    name: string,
  ): Promise<boolean> {
    const deadline = Date.now() + DEADLINE_MS;
    while (Date.now() < deadline) {
      const ds = await this.k8s.readObject(
        kubeconfig,
        'apps/v1',
        'DaemonSet',
        name,
        namespace,
      );
      if (everyNodeHasIt(ds?.status)) return true;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    this.logger.warn(
      `[app-migration] copy image still downloading in ${namespace} after ${DEADLINE_MS / 60_000} min; the restore finishes the download`,
    );
    return false;
  }
}
