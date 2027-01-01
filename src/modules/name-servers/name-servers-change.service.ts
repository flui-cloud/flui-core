import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import * as k8s from '@kubernetes/client-node';
import { DataSource, Repository } from 'typeorm';
import { withAdvisoryLock } from '../common/leadership/advisory-lock';
import {
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
  SLOW_FOR_NEW_NAMES,
  slowForNewNames,
} from '../infrastructure/clusters/utils/name-servers.core';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { ClusterNamesService } from './cluster-names.service';
import { HostScriptService } from './host-script.service';
import {
  ChangeState,
  changeMessage,
  changeProgress,
  newServers,
  nextServer,
  refusedBy,
  toPutBack,
  wentBack,
  withNewcomers,
  withProgress,
} from './name-servers-change.core';
import {
  ASK_OWN_SCRIPT,
  askScript,
  changeScript,
  parseAsked,
  parseServerAnswer,
  undoScript,
} from './name-servers.scripts';

const LOCK = 'flui-name-servers:';
const TRIES_TO_PUT_BACK = 3;
const AT_ONCE = 4;
const CONTROL_PLANE_LABEL = 'node-role.kubernetes.io/control-plane';

interface Work {
  operation: InfrastructureOperationEntity;
  cluster: ClusterEntity;
  kubeconfig: string;
  state: ChangeState;
}

/**
 * Changes the name servers of a cluster one server at a time. Everything it
 * has done is in the operation before the next step, so an API that restarts
 * half way goes on from there, and every step can be done twice.
 */
@Injectable()
export class NameServersChangeService {
  private readonly logger = new Logger(NameServersChangeService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly db: DataSource,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly hosts: HostScriptService,
    private readonly names: ClusterNamesService,
  ) {}

  async start(
    cluster: ClusterEntity,
    before: NameServersChoice,
    wanted: NameServersChoice,
    by: { userId?: string; email?: string },
  ): Promise<InfrastructureOperationEntity> {
    const state: ChangeState = {
      changeId: randomBytes(6).toString('hex'),
      phase: 'trying',
      before,
      wanted,
      servers: [],
      notes: [],
      by: by.email ?? null,
    };
    const operation = await this.operations.save(
      this.operations.create({
        operationType: OperationType.CHANGE_NAME_SERVERS,
        status: OperationStatus.IN_PROGRESS,
        resourceType: 'cluster',
        resourceId: cluster.id,
        resourceName: cluster.name,
        userId: by.userId,
        startedAt: new Date(),
        totalSteps: 1,
        currentStepIndex: 0,
        currentStepProgress: 0,
        progress: changeProgress(state),
        metadata: { names: state, message: changeMessage(state) } as never,
      }),
    );
    void this.resume();
    return operation;
  }

  /** Goes on with what an API that restarted left half done, and with what just started. */
  @Cron('40 * * * * *')
  async resume(): Promise<void> {
    try {
      const open = await this.operations.find({
        where: {
          operationType: OperationType.CHANGE_NAME_SERVERS,
          status: OperationStatus.IN_PROGRESS,
        },
      });
      await Promise.all(
        open.map(({ id }) =>
          withAdvisoryLock(this.db, LOCK + id, () => this.goOn(id)),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `A change of name servers did not go on: ${(error as Error).message}`,
      );
    }
  }

  private async goOn(id: string): Promise<void> {
    const operation = await this.operations.findOne({ where: { id } });
    if (operation?.status !== OperationStatus.IN_PROGRESS) return;
    const state = (operation.metadata as { names: ChangeState }).names;
    const cluster = await this.clusters.findOne({
      where: { id: operation.resourceId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      await this.end(
        operation,
        { ...state, phase: 'undone' },
        'The cluster is no longer there.',
      );
      return;
    }
    const work: Work = {
      operation,
      cluster,
      kubeconfig: this.encryption.decrypt(cluster.kubeconfigEncrypted),
      state,
    };
    while (!['done', 'undone'].includes(work.state.phase)) {
      await this.step(work);
    }
  }

  private async step(work: Work): Promise<void> {
    switch (work.state.phase) {
      case 'trying':
        return this.tryFirst(work);
      case 'servers':
        return this.changeNext(work);
      case 'applications':
        return this.applications(work);
      default:
        return this.putBack(work);
    }
  }

  /** Nothing has been touched yet: whatever goes wrong here ends it. */
  private async tryFirst(work: Work): Promise<void> {
    const { state, kubeconfig } = work;
    try {
      const nodes = await this.kube.listNodes(kubeconfig);
      const away = nodes.filter((one) => !isReady(one)).map(nameOf);
      if (away.length) {
        return await this.refuse(
          work,
          `${away.join(', ')} ${away.length === 1 ? 'does' : 'do'} not answer, and every server has to change. Nothing was changed.`,
        );
      }
      const servers = workersFirst(nodes).map(nameOf);
      const asked = newServers(state.before, state.wanted);
      const script =
        asked[0] === PROVIDER_NAME_SERVERS
          ? ASK_OWN_SCRIPT
          : askScript(
              state.wanted.source === 'addresses' ? state.wanted.servers : [],
            );
      const answers: Record<string, Record<string, boolean>> = {};
      for (let i = 0; i < servers.length; i += AT_ONCE) {
        await Promise.all(
          servers.slice(i, i + AT_ONCE).map(async (name) => {
            answers[name] = parseAsked(
              await this.hosts.run(kubeconfig, name, script),
            );
          }),
        );
      }
      const refused = refusedBy(state, answers);
      if (refused) return await this.refuse(work, refused);
      await this.save(work, {
        ...state,
        phase: 'servers',
        servers: servers.map((name) => ({ name, progress: 'waiting' })),
      });
    } catch (error) {
      await this.refuse(
        work,
        `The servers could not be asked (${(error as Error).message}). Nothing was changed.`,
      );
    }
  }

  private async changeNext(work: Work): Promise<void> {
    const name = nextServer(work.state);
    if (!name) return this.save(work, { ...work.state, phase: 'applications' });
    const { changeId, wanted } = work.state;
    try {
      const answer = parseServerAnswer(
        await this.hosts.run(
          work.kubeconfig,
          name,
          changeScript(changeId, wanted),
        ),
      );
      if (answer.kind === 'changed') {
        const state = withProgress(work.state, name, 'changed');
        return await this.save(work, {
          ...state,
          notes: answer.later
            ? [
                ...state.notes,
                `${name} was set up before this choice existed: until it restarts, its applications may also ask its provider's name server.`,
              ]
            : state.notes,
        });
      }
      if (answer.kind === 'back') {
        return await this.goBack(
          withProgress(work.state, name, 'back'),
          work,
          `On ${name}, ${answer.why}`,
        );
      }
      await this.goBack(
        withProgress(work.state, name, 'changed'),
        work,
        `${name} did not say how it went`,
      );
    } catch (error) {
      await this.goBack(
        withProgress(work.state, name, 'changed'),
        work,
        `${name} could not be changed (${(error as Error).message})`,
      );
    }
  }

  /** The cluster's own DNS starts again with the new ones; if it finds no names, all goes back. */
  private async applications(work: Work): Promise<void> {
    const { kubeconfig } = work;
    try {
      const now = (await this.kube.listNodes(kubeconfig)).map(nameOf);
      const all = withNewcomers(work.state, now);
      if (nextServer(all)) {
        return await this.save(work, { ...all, phase: 'servers' });
      }
      await this.names.restart(kubeconfig);
      for (const server of someOf(now)) {
        if (!(await this.names.found(kubeconfig, server))) {
          return await this.goBack(
            work.state,
            work,
            `Applications on ${server} stopped finding names`,
          );
        }
      }
    } catch (error) {
      return this.goBack(
        work.state,
        work,
        `Names could not be checked for applications (${(error as Error).message})`,
      );
    }
    await this.finish(work);
  }

  private async finish(work: Work): Promise<void> {
    const { wanted } = work.state;
    const now = await this.clusters.findOne({ where: { id: work.cluster.id } });
    await this.clusters.update(
      { id: work.cluster.id },
      {
        metadata: {
          ...(now ?? work.cluster).metadata,
          nameServers: wanted,
        } as never,
      },
    );
    const notes = [...work.state.notes];
    try {
      await this.names.followWithCertificates(work.kubeconfig, wanted);
    } catch (error) {
      this.logger.warn(
        `${work.cluster.name}: certificates still check names as before: ${(error as Error).message}`,
      );
      notes.push('Certificates still check names through the earlier ones.');
    }
    if (slowForNewNames(wanted)) notes.push(SLOW_FOR_NEW_NAMES);
    work.state = { ...work.state, phase: 'done', notes };
    await this.end(work.operation, work.state);
  }

  private goBack(state: ChangeState, work: Work, why: string): Promise<void> {
    this.logger.warn(`${work.cluster.name}: ${why}; going back`);
    return this.save(work, { ...state, phase: 'undoing', why });
  }

  private async putBack(work: Work): Promise<void> {
    for (const name of toPutBack(work.state)) {
      const back = await this.undoneOn(work, name);
      await this.save(
        work,
        withProgress(work.state, name, back ? 'back' : 'not_back'),
      );
    }
    await this.names.restart(work.kubeconfig).catch((error) => {
      this.logger.warn(
        `${work.cluster.name}: after going back, ${(error as Error).message}`,
      );
    });
    const why = wentBack(work.state);
    work.state = { ...work.state, phase: 'undone', why };
    await this.end(work.operation, work.state, why);
  }

  private async undoneOn(work: Work, name: string): Promise<boolean> {
    const script = undoScript(work.state.changeId);
    for (let i = 0; i < TRIES_TO_PUT_BACK; i++) {
      const said = await this.hosts
        .run(work.kubeconfig, name, script)
        .catch(() => '');
      if (parseServerAnswer(said).kind === 'undone') return true;
    }
    return false;
  }

  private async refuse(work: Work, why: string): Promise<void> {
    work.state = { ...work.state, phase: 'undone', why };
    await this.end(work.operation, work.state, why);
  }

  private async save(work: Work, state: ChangeState): Promise<void> {
    work.state = state;
    await this.write(work.operation, state);
  }

  private async end(
    operation: InfrastructureOperationEntity,
    state: ChangeState,
    wrong?: string,
  ): Promise<void> {
    operation.status = wrong
      ? OperationStatus.FAILED
      : OperationStatus.COMPLETED;
    operation.completedAt = new Date();
    if (wrong) operation.errorMessage = wrong;
    await this.write(operation, state);
  }

  private async write(
    operation: InfrastructureOperationEntity,
    state: ChangeState,
  ): Promise<void> {
    operation.metadata = {
      ...operation.metadata,
      names: state,
      message: operation.errorMessage ?? changeMessage(state),
    } as never;
    operation.progress = changeProgress(state);
    await this.operations.save(operation);
  }
}

const nameOf = (node: k8s.V1Node): string => node.metadata?.name ?? '';

const isReady = (node: k8s.V1Node): boolean =>
  (node.status?.conditions ?? []).some(
    (one) => one.type === 'Ready' && one.status === 'True',
  );

/** The servers that keep the cluster itself come last, once the others have shown that it works. */
function workersFirst(nodes: k8s.V1Node[]): k8s.V1Node[] {
  const keeps = (one: k8s.V1Node) =>
    one.metadata?.labels?.[CONTROL_PLANE_LABEL] === 'true' ? 1 : 0;
  return [...nodes].sort(
    (a, b) => keeps(a) - keeps(b) || nameOf(a).localeCompare(nameOf(b)),
  );
}

/** The first and the last: enough to see a copy of the DNS that does not work, without asking all. */
const someOf = (names: string[]): string[] => [
  ...new Set([names[0], names.at(-1)].filter((one): one is string => !!one)),
];
