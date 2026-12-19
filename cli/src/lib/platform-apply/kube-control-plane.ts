import * as fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import * as k8s from '@kubernetes/client-node';
import { KubernetesService } from 'src/modules/infrastructure/shared/services/kubernetes.service';
import { ManifestMasterService } from 'src/modules/platform-updates/services/manifest-master.service';
import { overrideKubeconfigServer } from 'src/common/k8s/kubeconfig-server-override';
import { CliSshService } from '../../services/cli-ssh.service';
import { SshTarget } from '../cluster-ssh-target';
import { TUNNEL_HOST, pickTunnelPort } from '../tunnel-local-port';
import { ControlPlane } from './control-plane';
import { PLATFORM_DB_USER } from './apply-sql';

const NAMESPACE = 'flui-system';
const DATABASE_SELECTOR = 'app=postgres';
const DATABASE_CONTAINER = 'postgres';
const KUBE_API_PORT = 6443;
const FIRST_LOCAL_PORT = 16443;
const POD_GONE_TIMEOUT_MS = 120_000;

export interface KubeApiTunnel {
  kubeconfig: string;
  close(): void;
}

/**
 * The control cluster's API listens on its private network only, so the
 * command reaches it the way `flui dev tunnel` does: a forward to the master's
 * loopback, which the cluster's certificate names.
 */
export async function openKubeApiTunnel(
  ssh: CliSshService,
  target: SshTarget,
  kubeconfig: string,
): Promise<KubeApiTunnel> {
  const localPort = await pickTunnelPort({ fallback: FIRST_LOCAL_PORT });
  const stop = new AbortController();
  let early: string | undefined;
  await new Promise<void>((resolve, reject) => {
    ssh
      .sshForward({
        host: target.host,
        port: target.port,
        username: target.user,
        forwards: [
          {
            localPort,
            remotePort: KUBE_API_PORT,
            remoteHost: '127.0.0.1',
            bindAddress: TUNNEL_HOST,
          },
        ],
        quiet: true,
        stop: stop.signal,
        onReady: resolve,
      })
      .then((exit) => {
        early = exit.output?.trim();
        const why = early || `ssh exited with ${exit.status ?? exit.signal}`;
        reject(new Error(`The tunnel to the master closed: ${why}`));
      }, reject);
  });
  return {
    kubeconfig: overrideKubeconfigServer(kubeconfig, {
      KUBECONFIG_SERVER_OVERRIDE: `https://${TUNNEL_HOST}:${localPort}`,
    }),
    close: () => stop.abort(),
  };
}

class LineCollector extends Writable {
  private pending = '';
  readonly lines: string[] = [];

  constructor(private readonly keep: (line: string) => boolean) {
    super();
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.pending += chunk.toString('utf-8');
    let at: number;
    while ((at = this.pending.indexOf('\n')) !== -1) {
      this.take(this.pending.slice(0, at));
      this.pending = this.pending.slice(at + 1);
    }
    cb();
  }

  override _final(cb: () => void): void {
    this.take(this.pending);
    this.pending = '';
    cb();
  }

  private take(line: string): void {
    if (line && this.keep(line)) this.lines.push(line);
  }

  text(): string {
    return [...this.lines, this.pending].filter(Boolean).join('\n');
  }
}

export class KubeControlPlane implements ControlPlane {
  private readonly master: ManifestMasterService;

  constructor(
    private readonly kube: KubernetesService,
    private readonly kubeconfig: string,
    private readonly masterNode: string,
  ) {
    this.master = new ManifestMasterService(kube);
  }

  readSecret(name: string): Promise<Record<string, string> | null> {
    return this.kube.readSecretData(this.kubeconfig, name, NAMESPACE);
  }

  async readConfig(
    configMap: string,
    key: string,
  ): Promise<string | undefined> {
    const cm = await this.kube.getResource(
      this.kubeconfig,
      'ConfigMap',
      configMap,
      NAMESPACE,
    );
    const body = (cm?.body ?? cm) as { data?: Record<string, string> } | null;
    return body?.data?.[key];
  }

  async psql(database: string, sql: string): Promise<string> {
    const out = new LineCollector(() => true);
    await this.kube.execStream(
      this.kubeconfig,
      NAMESPACE,
      DATABASE_SELECTOR,
      [
        'psql',
        '-U',
        PLATFORM_DB_USER,
        '-d',
        database,
        '-X',
        '-q',
        '-t',
        '-A',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      { stdin: Readable.from([sql]), stdout: out },
      DATABASE_CONTAINER,
    );
    return out.text();
  }

  async loadDump(sqlPath: string): Promise<string> {
    const out = new LineCollector((line) =>
      /\b(ERROR|FATAL|PANIC):/.test(line),
    );
    // Not through `sh -c 'exec psql …'`: on the Alpine database image psql
    // started that way exits at once without reading stdin, and the load
    // changes nothing.
    await this.kube.execStream(
      this.kubeconfig,
      NAMESPACE,
      DATABASE_SELECTOR,
      [
        'psql',
        '-U',
        PLATFORM_DB_USER,
        '-d',
        'postgres',
        '-X',
        '-q',
        '-v',
        'ON_ERROR_STOP=0',
      ],
      { stdin: fs.createReadStream(sqlPath), stdout: null, stderr: out },
      DATABASE_CONTAINER,
    );
    return out.text();
  }

  async replicas(deployment: string): Promise<number | null> {
    const found = await this.kube.getResource(
      this.kubeconfig,
      'Deployment',
      deployment,
      NAMESPACE,
    );
    const body = (found?.body ?? found) as {
      spec?: { replicas?: number };
    } | null;
    if (!body) return null;
    return body.spec?.replicas ?? 1;
  }

  scale(deployment: string, replicas: number): Promise<void> {
    return this.kube.scaleWorkload(
      this.kubeconfig,
      'Deployment',
      NAMESPACE,
      deployment,
      replicas,
    );
  }

  async removePods(deployment: string): Promise<void> {
    const core = this.kube
      .makeKubeConfig(this.kubeconfig)
      .makeApiClient(k8s.CoreV1Api);
    const selector = `app=${deployment}`;
    const started = Date.now();
    for (;;) {
      const pods = await this.kube.listPodsByLabel(
        this.kubeconfig,
        NAMESPACE,
        selector,
      );
      if (pods.length === 0) return;
      if (Date.now() - started > POD_GONE_TIMEOUT_MS) {
        throw new Error(`The pods of ${deployment} did not go away in time.`);
      }
      for (const pod of pods) {
        const name = pod.metadata?.name;
        if (!name) continue;
        await core
          .deleteNamespacedPod({
            name,
            namespace: NAMESPACE,
            gracePeriodSeconds: 0,
          })
          .catch(() => undefined);
      }
      await this.sleep(2_000);
    }
  }

  waitReady(deployment: string, timeoutMs: number): Promise<boolean> {
    return this.kube.waitForReady(
      this.kubeconfig,
      'Deployment',
      deployment,
      NAMESPACE,
      timeoutMs,
    );
  }

  restart(deployment: string): Promise<void> {
    return this.kube.restartWorkload(
      this.kubeconfig,
      'Deployment',
      NAMESPACE,
      deployment,
    );
  }

  patchSecret(name: string, values: Record<string, string>): Promise<void> {
    return this.kube.patchSecret(this.kubeconfig, NAMESPACE, name, values);
  }

  async declareInMasterFile(
    file: string,
    values: Record<string, string>,
  ): Promise<void> {
    await this.master.replaceSecretValues(
      this.kubeconfig,
      this.masterNode,
      file,
      values,
    );
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
