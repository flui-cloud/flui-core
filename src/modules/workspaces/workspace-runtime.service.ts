import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as k8s from '@kubernetes/client-node';
import { lookup } from 'node:dns/promises';
import { PassThrough, Readable, Writable } from 'node:stream';
import { Repository } from 'typeorm';
import { workspaceImage } from '../../config/workspace-image.config';
import { publicApiBaseUrl } from '../../config/public-urls';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { EgressPolicyService } from '../infrastructure/egress/egress-policy.service';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { ServerIsolationService } from '../node-maintenance/server-isolation.service';
import { FluiStorageClass } from '../infrastructure/clusters/constants/storage-conventions';
import { isPublicIpv4 } from '../dns/utils/ingress-addresses.core';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { promString } from '../observability/utils/promql';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import {
  WorkspaceActivity,
  WorkspaceEntity,
} from './entities/workspace.entity';
import {
  FILES_CLAIM,
  RESERVED_CPU,
  WORKSPACE_APP,
  WORKSPACE_SELECTOR,
  WORKSPACE_SIZES,
  WorkspaceSize,
  WorkspaceSpec,
  buildFluiDoor,
  buildWorkspaceBase,
  buildWorkspaceMachine,
} from './workspace-manifests';
import {
  HOME_GB,
  WORKSPACE_REASON,
  activitySaid,
  WorkspaceReason,
  hasRoom,
} from './workspaces.core';

const LOOK_LIMIT_MS = 15_000;
const ANSWER_MAX = 256 * 1_024;
/** Bound in the Workspace's tmux: closing the connection alone would leave the program there. */
const LEAVE_LIMIT_MS = 5_000;
const LEAVE = '\x1b[7701~';
const UNSENT_MAX = 1_024 * 1_024;
const TOOLS = '/opt/workspace/bin';

export type Machine =
  | { state: 'none' }
  | { state: 'leaving' }
  | { state: 'coming'; problem: WorkspaceReason | null }
  | { state: 'ready'; pod: string; generation: number; restarts: number };

export interface OpenTerminal {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  resume(): void;
  close(): void;
}

/** A terminal's size, sent to the server beside what is typed. */
class Screen extends Writable {
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super({ write: (_chunk, _encoding, done) => done() });
  }

  set(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.emit('resize');
  }
}

/** What the cluster is told and asked about a Workspace. It decides nothing. */
@Injectable()
export class WorkspaceRuntimeService {
  private readonly logger = new Logger(WorkspaceRuntimeService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly egress: EgressPolicyService,
    private readonly isolation: ServerIsolationService,
    private readonly metrics: PrometheusQueryService,
    private readonly config: ConfigService,
  ) {}

  async kubeconfigOf(clusterId: string): Promise<string> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error(`Cluster ${clusterId} cannot be reached`);
    }
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }

  /**
   * Whether the servers keep what runs on them apart, by what they report. It
   * is a property of the cluster, kept true by the servers themselves, so
   * opening a Workspace reads it and never tests the network again.
   */
  async isolated(clusterId: string): Promise<boolean> {
    return this.isolation.confirmedOn(
      clusterId,
      await this.kubeconfigOf(clusterId),
    );
  }

  async roomFor(
    clusterId: string,
    size: WorkspaceSize,
    namespace?: string,
  ): Promise<boolean> {
    const kubeconfig = await this.kubeconfigOf(clusterId);
    const need = {
      memoryMi: WORKSPACE_SIZES[size].reservedMi,
      cpu: RESERVED_CPU,
    };
    const home = namespace
      ? await this.serverOfFiles(kubeconfig, namespace)
      : null;
    const names = home
      ? [home]
      : (await this.kube.listNodes(kubeconfig))
          .filter((n) => !n.spec?.unschedulable)
          .map((n) => n.metadata?.name)
          .filter((n): n is string => !!n);
    const free = await this.freeMemory(clusterId);
    for (const name of names) {
      const capacity = await this.kube.getNodeCapacityByName(kubeconfig, name);
      if (!capacity) continue;
      const fits = hasRoom(
        {
          reservableMi: capacity.allocatable.memory - capacity.requested.memory,
          reservableCpu: capacity.allocatable.cpu - capacity.requested.cpu,
          freeMi: free.get(name) ?? null,
        },
        need,
      );
      if (fits) return true;
    }
    return false;
  }

  async prepare(workspace: WorkspaceEntity): Promise<void> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    const storageClass = await this.storageClassOf(
      kubeconfig,
      workspace.namespace,
    );
    const spec = { ...specOf(workspace), storageClass };
    for (const manifest of buildWorkspaceBase(spec)) {
      await this.kube.applyManifest(kubeconfig, manifest);
    }
    await this.fence(workspace);
  }

  everyServer(): Promise<string[]> {
    return this.egress.everyServer();
  }

  /** Written again at every start and on a schedule: servers come and go. */
  async fence(workspace: WorkspaceEntity): Promise<void> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    const servers = await this.everyServer();
    await this.egress.applyTo(
      kubeconfig,
      workspace.clusterId,
      workspace.namespace,
      true,
      servers,
    );
    await this.kube.applyManifest(
      kubeconfig,
      buildFluiDoor(workspace.id, workspace.namespace, [
        ...new Set([
          ...(await this.fluiAddresses()),
          ...servers.filter(isPublicIpv4),
        ]),
      ]),
    );
  }

  async setMachine(workspace: WorkspaceEntity, on: boolean): Promise<void> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    if (on) {
      await this.kube.applyManifest(
        kubeconfig,
        buildWorkspaceMachine(specOf(workspace), 1),
      );
      return;
    }
    const there = await this.kube.getResource(
      kubeconfig,
      'Deployment',
      WORKSPACE_APP,
      workspace.namespace,
    );
    if (!there) return;
    await this.kube.scaleWorkload(
      kubeconfig,
      'Deployment',
      workspace.namespace,
      WORKSPACE_APP,
      0,
    );
  }

  async machine(workspace: WorkspaceEntity): Promise<Machine> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    const pods = await this.pods(kubeconfig, workspace.namespace);
    if (!pods.length) return { state: 'none' };
    if (pods.some((p) => p.metadata?.deletionTimestamp)) {
      return { state: 'leaving' };
    }
    const pod = pods[0];
    const status = pod.status?.containerStatuses?.[0];
    if (status?.ready && pod.status?.phase === 'Running') {
      return {
        state: 'ready',
        pod: pod.metadata?.name ?? '',
        generation: Number(
          pod.metadata?.annotations?.['flui.cloud/generation'] ?? 0,
        ),
        restarts: status.restartCount ?? 0,
      };
    }
    const problem = problemOf(pod);
    const unplaced = !problem && !pod.spec?.nodeName;
    if (unplaced && (await this.filesMissing(kubeconfig, workspace))) {
      return { state: 'coming', problem: WORKSPACE_REASON.VOLUME };
    }
    return { state: 'coming', problem };
  }

  /** Null when it cannot be told, which is not the same as nothing running. */
  async activity(
    workspace: WorkspaceEntity,
    /** The terminals somebody still holds. The others are ended first. */
    held?: string[],
  ): Promise<WorkspaceActivity | null> {
    try {
      const said = activitySaid(
        await this.run(workspace, [
          'workspace-state',
          ...(held ? ['keep', ...held] : []),
        ]),
      );
      return { ...said, at: new Date().toISOString() };
    } catch (error) {
      this.logger.debug(
        `Workspace ${workspace.id} did not say what it is doing: ${String(error)}`,
      );
      return null;
    }
  }

  /** Runs one of the Workspace's own commands and reads its answer. */
  async run(
    workspace: WorkspaceEntity,
    command: string[],
    input?: string,
    limitMs = LOOK_LIMIT_MS,
  ): Promise<string> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    const chunks: Buffer[] = [];
    let size = 0;
    const over = new AbortController();
    // What answers belongs to the person, who may have put anything in its place.
    const stdout = new Writable({
      write(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size <= ANSWER_MAX) chunks.push(chunk);
        else over.abort(new Error('The Workspace answered too much'));
        done();
      },
    });
    const stop = new Promise<never>((_, reject) =>
      over.signal.addEventListener(
        'abort',
        () => reject(over.signal.reason as Error),
        { once: true },
      ),
    );
    const timer = setTimeout(
      () => over.abort(new Error('The Workspace did not answer in time')),
      limitMs,
    );
    await Promise.race([
      this.kube.execStream(
        kubeconfig,
        workspace.namespace,
        WORKSPACE_SELECTOR,
        [`${TOOLS}/${command[0]}`, ...command.slice(1)],
        {
          stdout,
          stdin: input === undefined ? null : Readable.from([input]),
        },
        WORKSPACE_APP,
        over.signal,
      ),
      stop,
    ]).finally(() => clearTimeout(timer));
    return Buffer.concat(chunks).toString('utf8').trim();
  }

  async openTerminal(
    workspace: WorkspaceEntity,
    command: string[],
    size: { cols: number; rows: number },
    on: {
      /** False when it has more than it can take: nothing more is sent until `resume`. */
      data: (text: string) => boolean;
      end: () => void;
    },
  ): Promise<OpenTerminal> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    const machine = await this.machine(workspace);
    if (machine.state !== 'ready') throw new Error('The Workspace is not on');
    const input = new PassThrough();
    const screen = new Screen(size.cols, size.rows);
    // A character may arrive in two halves.
    const decoder = new TextDecoder('utf-8');
    screen._write = (chunk: Buffer, _encoding, done) => {
      if (!on.data(decoder.decode(chunk, { stream: true }))) socket?.pause();
      done();
    };
    const socket: Awaited<ReturnType<k8s.Exec['exec']>> = await new k8s.Exec(
      this.kube.makeKubeConfig(kubeconfig),
    ).exec(
      workspace.namespace,
      machine.pod,
      WORKSPACE_APP,
      [`${TOOLS}/${command[0]}`, ...command.slice(1)],
      screen,
      null,
      input,
      true,
    );
    socket.on('close', on.end);
    socket.on('error', on.end);
    screen.set(size.cols, size.rows);
    return {
      write: (data) => {
        // Nothing reads it any more: what is typed would pile up here.
        if (socket.bufferedAmount > UNSENT_MAX) socket.terminate();
        else input.write(data);
      },
      resize: (cols, rows) => screen.set(cols, rows),
      resume: () => socket.resume(),
      close: () => {
        // The connection closes by itself once the program there has left. Said
        // more than once: tmux takes keys that come close together for a paste.
        const again = setInterval(
          () => input.write(LEAVE),
          300 + Math.random() * 300,
        );
        const limit = setTimeout(() => socket.terminate(), LEAVE_LIMIT_MS);
        socket.on('close', () => {
          clearInterval(again);
          clearTimeout(limit);
        });
        input.write(LEAVE);
      },
    };
  }

  async removeAll(workspace: WorkspaceEntity): Promise<boolean> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    await this.kube.deleteNamespace(kubeconfig, workspace.namespace);
    return !(await this.kube.namespaceRemains(kubeconfig, workspace.namespace));
  }

  private async pods(
    kubeconfig: string,
    namespace: string,
  ): Promise<k8s.V1Pod[]> {
    const core = this.kube
      .makeKubeConfig(kubeconfig)
      .makeApiClient(k8s.CoreV1Api);
    const { items } = await core.listNamespacedPod({
      namespace,
      labelSelector: WORKSPACE_SELECTOR,
    });
    // One that finished badly is replaced by itself and says nothing of now.
    return (items ?? []).filter(
      (p) => p.status?.phase !== 'Failed' && p.status?.phase !== 'Succeeded',
    );
  }

  /**
   * The server's own disk where Flui keeps one: the usual class may be a folder
   * shared over the network. Volumes already made keep theirs, which cannot change.
   */
  private async storageClassOf(
    kubeconfig: string,
    namespace: string,
  ): Promise<string | null> {
    const claim = await this.kube.getResource(
      kubeconfig,
      'PersistentVolumeClaim',
      FILES_CLAIM,
      namespace,
    );
    if (claim) return claim.spec?.storageClassName ?? null;
    const own = await this.kube.getResource(
      kubeconfig,
      'StorageClass',
      FluiStorageClass.LOCAL,
    );
    return own ? FluiStorageClass.LOCAL : null;
  }

  /** Storage that does not answer leaves the volume waiting, and says nothing. */
  private async filesMissing(
    kubeconfig: string,
    { namespace }: WorkspaceEntity,
  ): Promise<boolean> {
    const claim = await this.kube.getResource(
      kubeconfig,
      'PersistentVolumeClaim',
      FILES_CLAIM,
      namespace,
    );
    return claim?.status?.phase === 'Pending';
  }

  /** The files live on one server, so the Workspace runs there or nowhere. */
  private async serverOfFiles(
    kubeconfig: string,
    namespace: string,
  ): Promise<string | null> {
    const claim = await this.kube.getResource(
      kubeconfig,
      'PersistentVolumeClaim',
      FILES_CLAIM,
      namespace,
    );
    return (
      claim?.metadata?.annotations?.['volume.kubernetes.io/selected-node'] ??
      null
    );
  }

  private async freeMemory(clusterId: string): Promise<Map<string, number>> {
    const free = new Map<string, number>();
    try {
      const { data } = await this.metrics.queryInstant(
        `min by (node) (node_memory_MemAvailable_bytes{cluster_id="${promString(clusterId)}"})`,
      );
      for (const { metric, value } of data?.result ?? []) {
        if (metric?.node) {
          free.set(metric.node, Math.floor(Number(value?.[1]) / 1_048_576));
        }
      }
    } catch (error) {
      this.logger.debug(`Free memory could not be read: ${String(error)}`);
    }
    return free;
  }

  private async fluiAddresses(): Promise<string[]> {
    const base = publicApiBaseUrl((key) => this.config.get<string>(key));
    try {
      const { hostname } = new URL(base);
      const found = await lookup(hostname, { all: true, family: 4 });
      return found
        .map((f) => f.address)
        .filter((a) => !a.startsWith('127.'))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }
}

export function specOf(workspace: WorkspaceEntity): WorkspaceSpec {
  const image = workspaceImage();
  if (!image) throw new Error('No Workspace environment is set');
  return {
    id: workspace.id,
    namespace: workspace.namespace,
    uid: workspace.uid,
    size: workspace.size,
    filesGb: workspace.filesGb,
    homeGb: HOME_GB,
    image,
    generation: workspace.generation,
  };
}

function problemOf(pod: k8s.V1Pod): WorkspaceReason | null {
  const waiting = pod.status?.containerStatuses?.[0]?.state?.waiting?.reason;
  if (/ErrImage|ImagePull|InvalidImage/.test(waiting ?? '')) {
    return WORKSPACE_REASON.IMAGE;
  }
  const scheduled = pod.status?.conditions?.find(
    (c) => c.type === 'PodScheduled',
  );
  if (scheduled?.status !== 'False') return null;
  return /volume|PersistentVolumeClaim|node affinity/i.test(
    scheduled.message ?? '',
  )
    ? WORKSPACE_REASON.VOLUME
    : WORKSPACE_REASON.NO_ROOM;
}
