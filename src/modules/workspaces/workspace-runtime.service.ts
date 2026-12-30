import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as k8s from '@kubernetes/client-node';
import { lookup } from 'node:dns/promises';
import { PassThrough, Readable, Writable } from 'node:stream';
import { Repository } from 'typeorm';
import { workspaceImage } from '../../config/workspace-image.config';
import { publicApiBaseUrl } from '../../config/public-urls';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import { WORKSPACE_LABEL } from '../infrastructure/egress/egress-policy.core';
import { EgressPolicyService } from '../infrastructure/egress/egress-policy.service';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { withTimeout } from '../infrastructure/shared/utils/with-timeout.util';
import type { IsolationAnswer } from '../node-maintenance/server-isolation.core';
import { ServerIsolationService } from '../node-maintenance/server-isolation.service';
import { FluiStorageClass } from '../infrastructure/clusters/constants/storage-conventions';
import { isPublicIpv4 } from '../dns/utils/ingress-addresses.core';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import {
  WorkspaceActivity,
  WorkspaceEntity,
} from './entities/workspace.entity';
import {
  FILES_CLAIM,
  WORKSPACE_APP,
  WORKSPACE_SELECTOR,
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
} from './workspaces.core';
import { NODE } from './workspace-chat.program';
import {
  Room,
  ServerRoom,
  isShort,
  neighbours,
  takesNew,
  promisedOn,
  roomFor,
  totalMemoryMi,
} from './workspace-room.core';

const LOOK_LIMIT_MS = 15_000;
const ANSWER_MAX = 256 * 1_024;
/** Bound in the Workspace's tmux: closing the connection alone would leave the program there. */
const LEAVE_LIMIT_MS = 5_000;
const LEAVE = '\x1b[7701~';
const UNSENT_MAX = 1_024 * 1_024;
const TOOLS = '/opt/workspace/bin';
const TMUX = '/usr/bin/tmux';
/** Programs of the environment itself, named whole so that none of the person's is run instead. */
const OF_THE_SYSTEM: readonly string[] = [TMUX, NODE];

/**
 * A script being run looks like the shell it runs in, so what counts is whether
 * the shell of the terminal has anything under it.
 */
const AT_REST = `
const { execFileSync } = require('node:child_process');
const { readdirSync, readFileSync } = require('node:fs');
const [shell, name] = execFileSync('${TMUX}', ['display-message', '-p', '-t', process.argv[1], '#{pane_pid} #{pane_current_command}'], { encoding: 'utf8' }).trim().split(' ');
const parents = readdirSync('/proc').filter((p) => /^[0-9]+$/.test(p)).map((p) => {
  try { return readFileSync('/proc/' + p + '/stat', 'utf8').split(') ').pop().split(' ')[1]; } catch { return ''; }
});
process.stdout.write(String(/^(bash|sh|zsh|fish|dash)$/.test(name) && !parents.includes(shell)));
`;

export type Machine =
  | { state: 'none' }
  | { state: 'leaving' }
  | { state: 'coming'; problem: WorkspaceReason | null }
  | { state: 'ready'; pod: string; generation: number; restarts: number };

interface Listener {
  /** False when it has more than it can take: nothing more is sent until `resume`. */
  data: (text: string) => boolean;
  end: () => void;
}

export interface OpenStream {
  send(message: object): void;
  resume(): void;
  close(): void;
}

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
    private readonly config: ConfigService,
  ) {}

  clusterDeleted(clusterId: string): Promise<boolean> {
    return this.clusters.existsBy({
      id: clusterId,
      status: ClusterStatus.DELETED,
    });
  }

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

  /** The same, telling a server that says no from one that has not said yet. */
  async isolationAnswer(clusterId: string): Promise<IsolationAnswer> {
    return this.isolation.answerOf(
      clusterId,
      await this.kubeconfigOf(clusterId),
    );
  }

  /** Which servers can take it: only its own once it has files on one. */
  async roomFor(
    clusterId: string,
    size: WorkspaceSize,
    namespace: string,
  ): Promise<Room> {
    const kubeconfig = await this.kubeconfigOf(clusterId);
    const home = await this.serverOfFiles(kubeconfig, namespace);
    const nodes = (await this.kube.listNodes(kubeconfig)).filter((n) =>
      home ? n.metadata?.name === home : takesNew(n),
    );
    const metrics = new k8s.Metrics(this.kube.makeKubeConfig(kubeconfig));
    const [inUse, useByNamespace, pods, machines] = await Promise.all([
      this.memoryOfServers(metrics),
      this.memoryByNamespace(metrics),
      this.kube.listPodsEverywhere(kubeconfig, WORKSPACE_LABEL),
      this.kube.listDeploymentsEverywhere(kubeconfig, WORKSPACE_LABEL),
    ]);
    const others = neighbours(pods, machines, namespace);
    const servers: ServerRoom[] = [];
    for (const node of nodes) {
      const name = node.metadata?.name ?? '';
      const capacity = await this.kube.getNodeCapacityByName(kubeconfig, name);
      if (!capacity) continue;
      const totalMi = totalMemoryMi(node);
      servers.push({
        name,
        totalMi,
        allocatable: capacity.allocatable,
        requested: capacity.requested,
        short: isShort(node),
        freeMi: inUse.has(name) ? totalMi - inUse.get(name)! : null,
        ...promisedOn(name, others, useByNamespace),
      });
    }
    return roomFor(size, servers);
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

  /** `servers` are the ones found to have room. Left out, a machine already there stays where it is. */
  async setMachine(
    workspace: WorkspaceEntity,
    on: boolean,
    servers?: string[],
  ): Promise<void> {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    if (on) {
      await this.kube.applyManifest(
        kubeconfig,
        buildWorkspaceMachine(specOf(workspace), 1, servers),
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

  /** Ends a terminal and what runs in it. Every page that has it open is told. */
  async endTerminal(workspace: WorkspaceEntity, name: string): Promise<void> {
    await this.run(workspace, [TMUX, 'kill-session', '-t', `=${name}`]);
  }

  /** Whether a terminal is there with nothing but its prompt. Not knowing is no. */
  async atRest(workspace: WorkspaceEntity, name: string): Promise<boolean> {
    try {
      const said = await this.run(workspace, [
        NODE,
        '-e',
        AT_REST,
        `=${name}:`,
      ]);
      return said === 'true';
    } catch (error) {
      this.logger.debug(`Workspace ${workspace.id}, ${name}: ${String(error)}`);
      return false;
    }
  }

  /** Types a command at the prompt of a terminal, as its owner would. */
  async typeAt(
    workspace: WorkspaceEntity,
    name: string,
    command: string,
  ): Promise<void> {
    const at = `=${name}:`;
    const to = ['send-keys', '-t', at];
    await this.run(workspace, [
      TMUX,
      // Scrolled back, a terminal would take the keys for itself.
      ...['if-shell', '-F', '-t', at, '#{pane_in_mode}'],
      ...[`send-keys -t '${at}' -X cancel`, ';'],
      // What was half written goes away, on both sides of the cursor.
      ...[...to, 'C-e', ';'],
      ...[...to, 'C-u', ';'],
      ...[...to, '-l', command, ';'],
      ...[...to, 'Enter'],
    ]);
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
        [
          OF_THE_SYSTEM.includes(command[0])
            ? command[0]
            : `${TOOLS}/${command[0]}`,
          ...command.slice(1),
        ],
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
    on: Listener,
  ): Promise<OpenTerminal> {
    const screen = new Screen(size.cols, size.rows);
    const { socket, input } = await this.join(
      workspace,
      [`${TOOLS}/${command[0]}`, ...command.slice(1)],
      screen,
      on,
      true,
    );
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

  /** One of Flui's own programs in there, spoken to a line at a time. */
  async openStream(
    workspace: WorkspaceEntity,
    command: string[],
    on: Listener,
  ): Promise<OpenStream> {
    const { socket, input } = await this.join(
      workspace,
      command,
      new Writable(),
      on,
      false,
    );
    const send = (message: object) => {
      if (socket.bufferedAmount > UNSENT_MAX) socket.terminate();
      else input.write(`${JSON.stringify(message)}\n`);
    };
    return {
      send,
      resume: () => socket.resume(),
      close: () => {
        const limit = setTimeout(() => socket.terminate(), LEAVE_LIMIT_MS);
        socket.on('close', () => clearTimeout(limit));
        send({ do: 'bye' });
      },
    };
  }

  private async join(
    workspace: WorkspaceEntity,
    command: string[],
    output: Writable,
    on: Listener,
    screen: boolean,
  ) {
    const kubeconfig = await this.kubeconfigOf(workspace.clusterId);
    const machine = await this.machine(workspace);
    if (machine.state !== 'ready') throw new Error('The Workspace is not on');
    const input = new PassThrough();
    // A character may arrive in two halves.
    const decoder = new TextDecoder('utf-8');
    output._write = (chunk: Buffer, _encoding, done) => {
      if (!on.data(decoder.decode(chunk, { stream: true }))) socket?.pause();
      done();
    };
    const socket: Awaited<ReturnType<k8s.Exec['exec']>> = await new k8s.Exec(
      this.kube.makeKubeConfig(kubeconfig),
    ).exec(
      workspace.namespace,
      machine.pod,
      WORKSPACE_APP,
      command,
      output,
      null,
      input,
      screen,
    );
    socket.on('close', on.end);
    socket.on('error', on.end);
    return { socket, input };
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

  /**
   * Not what Linux calls available: the kubelet also counts files it could let
   * go of, and is the one that decides when pods have to leave.
   */
  private async memoryOfServers(
    metrics: k8s.Metrics,
  ): Promise<Map<string, number>> {
    const said = await withTimeout(metrics.getNodeMetrics(), LOOK_LIMIT_MS);
    return new Map(
      (said?.items ?? []).map(({ metadata, usage }) => [
        metadata?.name ?? '',
        this.kube.parseMemory(usage?.memory ?? '0'),
      ]),
    );
  }

  private async memoryByNamespace(
    metrics: k8s.Metrics,
  ): Promise<Map<string, number>> {
    const said = await withTimeout(metrics.getPodMetrics(), LOOK_LIMIT_MS);
    const use = new Map<string, number>();
    for (const { metadata, containers } of said?.items ?? []) {
      const key = metadata?.namespace ?? '';
      const mi = (containers ?? []).reduce(
        (sum, c) => sum + this.kube.parseMemory(c.usage?.memory ?? '0'),
        0,
      );
      use.set(key, (use.get(key) ?? 0) + mi);
    }
    return use;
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
  const waiting = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ].map((c) => c.state?.waiting?.reason ?? '');
  if (waiting.some((why) => /ErrImage|ImagePull|InvalidImage/.test(why))) {
    return WORKSPACE_REASON.IMAGE;
  }
  const scheduled = pod.status?.conditions?.find(
    (c) => c.type === 'PodScheduled',
  );
  if (scheduled?.status !== 'False') return null;
  return /volume/i.test(scheduled.message ?? '')
    ? WORKSPACE_REASON.VOLUME
    : WORKSPACE_REASON.NO_ROOM;
}
