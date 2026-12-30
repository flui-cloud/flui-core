import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import type * as k8s from '@kubernetes/client-node';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationEventsGateway } from '../../applications/gateway/application-events.gateway';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { beingDestroyed } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { CrashDiagnosisEntity } from '../entities/crash-diagnosis.entity';
import { toCrashDiagnosisDto } from '../mappers/crash-diagnosis.mapper';
import { CrashDiagnosesRepository } from '../repositories/crash-diagnoses.repository';
import { DiagnosticEngineService } from './diagnostic-engine.service';
import {
  NO_ENDPOINT_PATTERN_KEY,
  isReady,
  livePods,
  recovered,
} from './recovery.core';

const TROUBLED = [
  ApplicationStatus.DEGRADED,
  ApplicationStatus.FAILED,
  ApplicationStatus.WAITING_FOR_ROOM,
];
/** Younger than this a copy is starting, and the deployment guard is watching it. */
const SETTLED_MS = 120_000;

const sameThing = (d: {
  category: string;
  containerName: string | null;
}): string => `${d.category}|${d.containerName ?? ''}`;

/**
 * Keeps the diagnoses true: closes the ones that are over and writes one for
 * an application that broke long after its deployment, when nothing watches it
 * any more. It reads the copies as they are, so a restart of the API loses
 * nothing.
 */
@Injectable()
export class DiagnosisSweepService {
  private readonly logger = new Logger(DiagnosisSweepService.name);
  private sweeping = false;

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly diagnoses: CrashDiagnosesRepository,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly engine: DiagnosticEngineService,
    private readonly events: ApplicationEventsGateway,
  ) {}

  @Cron('*/30 * * * * *')
  async sweep(now: Date = new Date()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const open = byApp(await this.diagnoses.findOpen());
      const apps = await this.toLookAt([...open.keys()]);
      const kubeconfigs = await this.kubeconfigs(apps);
      await Promise.all(
        [...kubeconfigs].map(async ([clusterId, kubeconfig]) => {
          for (const app of apps.filter((a) => a.clusterId === clusterId)) {
            await this.look(app, kubeconfig, open.get(app.id) ?? [], now);
          }
        }),
      );
    } catch (error) {
      this.logger.warn(`Diagnoses not swept: ${(error as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private toLookAt(withOpen: string[]): Promise<ApplicationEntity[]> {
    return this.apps.find({
      where: [
        { status: In(TROUBLED), deletedAt: IsNull() },
        ...(withOpen.length ? [{ id: In(withOpen), deletedAt: IsNull() }] : []),
      ],
    });
  }

  private async kubeconfigs(
    apps: ApplicationEntity[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(apps.map((a) => a.clusterId))];
    if (!ids.length) return new Map();
    const clusters = await this.clusters.find({ where: { id: In(ids) } });
    return new Map(
      clusters
        .filter((c) => c.kubeconfigEncrypted && !beingDestroyed(c))
        .map((c) => [c.id, this.encryption.decrypt(c.kubeconfigEncrypted)]),
    );
  }

  private async look(
    app: ApplicationEntity,
    kubeconfig: string,
    open: CrashDiagnosisEntity[],
    now: Date,
  ): Promise<void> {
    try {
      const pods = await this.kubernetes.listPodsByLabel(
        kubeconfig,
        app.k8sNamespace,
        `flui-app-id=${app.id}`,
      );
      const over = open.filter((d) => this.over(app, d, pods, now));
      if (over.length) await this.close(app, over);
      if (TROUBLED.includes(app.status)) {
        const left = open.filter((d) => !over.includes(d));
        await this.explain(app, kubeconfig, pods, left, now);
      }
    } catch (error) {
      this.logger.debug(
        `Copies of ${app.slug} not read: ${(error as Error).message}`,
      );
    }
  }

  private over(
    app: ApplicationEntity,
    diagnosis: CrashDiagnosisEntity,
    pods: k8s.V1Pod[],
    now: Date,
  ): boolean {
    const stopped =
      app.status === ApplicationStatus.STOPPED && !livePods(pods).length;
    return stopped
      ? diagnosis.patternMatchedKey !== NO_ENDPOINT_PATTERN_KEY
      : recovered(diagnosis, pods, now.getTime());
  }

  private async close(
    app: ApplicationEntity,
    over: CrashDiagnosisEntity[],
  ): Promise<void> {
    await this.diagnoses.resolveAll(over.map((d) => d.id));
    const kinds = new Map<string, CrashDiagnosisEntity[]>();
    for (const d of over) {
      kinds.set(sameThing(d), [...(kinds.get(sameThing(d)) ?? []), d]);
    }
    for (const [{ containerName, category }, count] of [...kinds.values()].map(
      (same) => [same[0], same.length] as const,
    )) {
      this.events.emitCrashResolved(app.id, { containerName, category, count });
    }
    this.logger.log(`Closed ${over.length} diagnoses of ${app.slug}`);
  }

  /** A copy that is ready still carries its old restarts and events: they explain nothing now. */
  private async explain(
    app: ApplicationEntity,
    kubeconfig: string,
    pods: k8s.V1Pod[],
    open: CrashDiagnosisEntity[],
    now: Date,
  ): Promise<void> {
    const told = new Set(open.map(sameThing));
    for (const pod of livePods(pods).filter((p) => !isReady(p))) {
      const born = new Date(pod.metadata?.creationTimestamp ?? now).getTime();
      if (now.getTime() - born < SETTLED_MS) continue;
      const diagnosis = await this.engine.analyze({ app, kubeconfig, pod });
      if (!diagnosis || told.has(sameThing(diagnosis))) continue;
      const closed = await this.diagnoses.closedByPersonAt(
        app.id,
        diagnosis.category,
        diagnosis.containerName,
      );
      if (closed && born <= closed.getTime()) continue;
      told.add(sameThing(diagnosis));
      const entity = await this.diagnoses.create({
        applicationId: app.id,
        ...diagnosis,
      });
      this.events.emitCrashDiagnosis(app.id, toCrashDiagnosisDto(entity));
    }
  }
}

function byApp(
  open: CrashDiagnosisEntity[],
): Map<string, CrashDiagnosisEntity[]> {
  const found = new Map<string, CrashDiagnosisEntity[]>();
  for (const d of open) {
    found.set(d.applicationId, [...(found.get(d.applicationId) ?? []), d]);
  }
  return found;
}
