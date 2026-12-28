import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Or, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { AppManagementService } from '../../applications/services/app-management.service';
import {
  ApplicationDeployService,
  NEVER_QUEUED_MESSAGE,
  ReleaseOvertakenError,
} from '../../applications/services/application-deploy.service';
import { stillCarried } from '../../applications/utils/deploy-in-flight.util';
import { pendingEnvKeys } from '../../applications/utils/env-write.util';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { CatalogInstallProcessor } from '../../catalog/processors/catalog-install.processor';
import { RegistryImageCopyService } from '../../flui-registry/services/registry-image-copy.service';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { CopyDestination } from '../core/copy-remap.core';
import {
  inOrder,
  needsOf,
  ownImage,
  revisionOf,
} from '../core/copy-settle.core';
import { ChosenVersion, chooseVersions } from '../core/copy-versions.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import { usesData } from '../data/instance-data.core';
import type { StackInstanceVersion } from '../entities/stack-instance.entity';
import type { CopyRows } from './copy-rows.service';
import {
  CannotGoOnError,
  OutOfDateError,
  StepFailedError,
  UncertainDataError,
  ofComponent,
  whyNotReleased,
} from './executor-errors';
import {
  DataMark,
  ReleaseFacts,
  dataAfter,
  mayHaveRun,
  neverStarted,
  nextStep,
} from './release-step.core';

/** A copy whose rows are recorded, brought to the versions wanted of it. */
export interface CopyWork {
  kind: CopyDestination['kind'];
  snapshot: StackSnapshot;
  versions: StackInstanceVersion[];
  rows: CopyRows;
  /** The copy's address for each public one of the source, in lower case. */
  addresses?: Record<string, string>;
  /** When this attempt began. */
  since: Date;
  dataCheckedAt?: Date | null;
  /** Nothing has worked for so long that what is still starting is taken for stuck. */
  outOfTime?: boolean;
  /** Aborted as soon as something else is wanted, for what takes long. */
  stop?: AbortSignal;
  requestedBy: string | null;
  /** Makes the place it runs in, or brings it up to date. Once in a run, right before the first release. */
  beforeRelease: () => Promise<void>;
  /** Until everything runs again, nobody gets to it from outside. */
  closeAddresses?: () => Promise<void>;
  /** Throws once something else is wanted. */
  assertCurrent: () => Promise<void>;
  /** What is done to the data around each release. Only a temporary instance has it. */
  data?: CopyData;
}

export interface CopyData {
  /** Flui stopped it for a step, and it starts again whatever it ran. */
  paused(
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity,
  ): boolean;
  /** A step changed its data for the version it is released with. */
  changed(app: ApplicationEntity): boolean;
  /**
   * It has steps to run before an update, and all it misses was stopped for
   * them: what it needs starts again only after they are over.
   */
  preparesWithout(component: SnapshotComponent, missing: string[]): boolean;
  /** All of it runs and still nobody may be let in. */
  heldBack(): boolean;
  /** All of it runs on its data: what starts by itself may too, and what nothing needs any more goes. Null once it did. */
  over(): Promise<string | null>;
  /** False while something has still to happen before its release. */
  before(
    component: SnapshotComponent,
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity | null,
  ): Promise<boolean>;
  /** It runs. False while something has still to happen before others count on it. */
  running(
    component: SnapshotComponent,
    app: ApplicationEntity,
  ): Promise<boolean>;
}

export interface CopyProgress {
  total: number;
  running: number;
  /** Being released now, or started and waiting for a server with room. */
  moving: number;
  /** Everything that does not run yet, what waits for others included. */
  waitingFor: string[];
  /** Released and not running: it may recover, but not for ever. */
  unwell: string[];
}

/** What may be done for a component in this pass, besides looking at it. */
type May = 'look' | 'prepare' | 'start';
type Outcome = 'running' | 'moving' | 'held' | 'unwell';

const RELEASES = [
  OperationType.DEPLOY_APPLICATION,
  OperationType.ROLLBACK_APPLICATION,
];

/**
 * Releases the components of a copy, each once what it needs is running, and
 * finishes what came from the catalog. Every call looks at what is recorded,
 * starts what can start and returns: nothing is waited for here.
 */
@Injectable()
export class CopyComponentsService {
  private readonly logger = new Logger(CopyComponentsService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly deploys: ApplicationDeployService,
    private readonly management: AppManagementService,
    private readonly images: RegistryImageCopyService,
    private readonly catalog: CatalogInstallProcessor,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async advance(work: CopyWork): Promise<CopyProgress> {
    const { snapshot } = work;
    const versions = versionsOf(work);
    const ordered = inOrder({
      components: snapshot.components.map((source) => ({ source })),
    }).map((c) => c.source);
    const running = new Set<string>();
    const progress: CopyProgress = {
      total: ordered.length,
      running: 0,
      moving: 0,
      waitingFor: [],
      unwell: [],
    };
    let placed: Promise<void> | null = null;
    const place = () => (placed ??= work.beforeRelease());

    const errors: unknown[] = [];

    for (const [index, component] of ordered.entries()) {
      const version = versions.get(component.applicationId);
      const missing = needsOf({ source: component }).filter(
        (need) =>
          !running.has(need) &&
          ordered.slice(0, index).some((c) => c.applicationId === need),
      );
      let outcome: Outcome = 'held';
      try {
        // After one could not go on the others are still looked at, and nothing new is started.
        const may: May = errors.length
          ? 'look'
          : !missing.length
            ? 'start'
            : work.data?.preparesWithout(component, missing)
              ? 'prepare'
              : 'look';
        outcome = await this.advanceOne(work, component, version, may, place);
      } catch (error) {
        const known = ofComponent(error, component.label);
        if (known instanceof OutOfDateError) throw known;
        errors.push(known);
      }
      if (outcome === 'running') running.add(component.applicationId);
      else {
        progress.waitingFor.push(component.label);
        if (outcome === 'moving') progress.moving++;
        if (outcome === 'unwell') progress.unwell.push(component.label);
      }
    }
    if (errors.length) {
      throw (
        errors.find((e) => e instanceof UncertainDataError) ??
        errors.find((e) => e instanceof CannotGoOnError) ??
        errors[0]
      );
    }
    progress.running = running.size;
    await this.finishInstalls(work, running);
    return progress;
  }

  /** Of the ones asked about, those whose release is not over. Throws when one of them left its data in doubt. */
  async unsettled(
    work: CopyWork,
    components: SnapshotComponent[],
  ): Promise<string[]> {
    const versions = versionsOf(work);
    const waits: string[] = [];
    for (const component of components) {
      const version = versions.get(component.applicationId);
      const { step } = await this.look(work, component, version);
      if (step.do === 'wait') waits.push(component.label);
    }
    return waits;
  }

  /** The same without a word about their data: for when it is thrown away. */
  async releasing(
    work: CopyWork,
    components: SnapshotComponent[],
  ): Promise<string[]> {
    const going: string[] = [];
    for (const component of components) {
      const latest = await this.latestOf(rowOf(component, work));
      if (latest && isInFlight(latest) && stillCarried(latest, new Date())) {
        going.push(component.label);
      }
    }
    return going;
  }

  latestOf({
    id,
  }: ApplicationEntity): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: {
        resourceId: id,
        operationType: In(RELEASES),
        // Nothing was attempted by it: the one before is still what happened.
        errorMessage: Or(IsNull(), Not(NEVER_QUEUED_MESSAGE)),
      },
      order: { createdAt: 'DESC' },
    });
  }

  private async look(
    work: CopyWork,
    component: SnapshotComponent,
    version: ChosenVersion,
  ) {
    const app = rowOf(component, work);
    const own = ownImage({ source: component, version }, app.id);
    const { digest } = version.image;
    const latest = await this.latestOf(app);
    const facts: ReleaseFacts = {
      app,
      latest,
      wanted: { ref: own?.ref ?? version.image.ref, digest },
      usesData: usesData(component, work.snapshot),
      paused: !!latest && !!work.data?.paused(app, latest),
      since: work.since,
      dataCheckedAt: work.dataCheckedAt,
      now: new Date(),
    };
    let step = nextStep(facts);
    if (step.do === 'inspect') {
      facts.latest = await this.inspect(app, step.release, work.outOfTime);
      step = nextStep(facts);
    }
    if (step.do === 'uncertain') {
      const { errorMessage, status } = step.release;
      this.logger.warn(
        `${app.slug} may have half changed its data: ${errorMessage ?? status}`,
      );
      await this.holdStill(app);
      throw new UncertainDataError(
        component.label,
        becauseOf(
          app,
          status === OperationStatus.COMPLETED
            ? 'It was started and did not stay up.'
            : whyNotReleased(errorMessage),
        ),
      );
    }
    return { app, own, latest: facts.latest, step };
  }

  private async advanceOne(
    work: CopyWork,
    component: SnapshotComponent,
    version: ChosenVersion,
    may: May,
    place: () => Promise<void>,
  ): Promise<Outcome> {
    const { app, own, latest, step } = await this.look(
      work,
      component,
      version,
    );
    switch (step.do) {
      case 'done':
        return !work.data || (await work.data.running(component, app))
          ? 'running'
          : 'moving';
      case 'failed': {
        this.logger.warn(`${app.slug} was not released: ${step.reason}`);
        const reason = becauseOf(app, whyNotReleased(step.reason));
        if (work.data?.changed(app)) {
          throw new StepFailedError(
            component.label,
            `Its data was prepared for this version, and then it did not start. ${reason} The version before is not started again on data that changed. Try again and confirm that the data is good, create the data again, or remove this temporary instance.`,
          );
        }
        throw new CannotGoOnError(reason, component.label);
      }
      case 'release': {
        if (may === 'look') return 'held';
        await place();
        if (work.data && !(await work.data.before(component, app, latest))) {
          return 'moving';
        }
        if (may === 'prepare') return 'held';
        const moves = own && step.image === own.ref;
        if (moves) await this.images.copy(own.copy, work.stop);
        await this.release(
          work,
          app,
          version,
          step.image,
          latest,
          moves ? own.host : undefined,
        );
        return 'moving';
      }
      default:
        return isUnwell(app, latest) ? 'unwell' : 'moving';
    }
  }

  private async release(
    work: CopyWork,
    app: ApplicationEntity,
    version: ChosenVersion,
    image: string,
    latest: InfrastructureOperationEntity | null,
    host?: string,
  ): Promise<void> {
    await work.assertCurrent();
    const { replicas } = (latest?.metadata ?? {}) as DataMark;
    const revision = revisionOf(version);
    const source = app.sourceConfig as unknown as Record<string, string>;
    const moved = Object.entries(revision).some(([k, v]) => source?.[k] !== v);
    const toHost = host && host !== app.imageRegistryHost;
    if (moved || toHost || (replicas && app.replicas === 0)) {
      await this.applications.update(app.id, {
        ...(moved ? { sourceConfig: { ...source, ...revision } as never } : {}),
        ...(toHost ? { imageRegistryHost: host } : {}),
        ...(replicas && app.replicas === 0 ? { replicas } : {}),
      });
    }
    try {
      await this.deploys.setDesiredImage(app.id, image, {
        userId: work.requestedBy ?? app.userId ?? undefined,
        origin: 'system',
        expectedGeneration: app.desiredImageGeneration ?? 0,
        byCopy: true,
      });
    } catch (error) {
      // Somebody else released it between the read and here: the next look sees that one.
      if (!(error instanceof ReleaseOvertakenError)) throw error;
    }
  }

  /** Doubt is written on the release, or it would be forgotten with its containers. */
  private async inspect(
    app: ApplicationEntity,
    release: InfrastructureOperationEntity,
    outOfTime = false,
  ): Promise<InfrastructureOperationEntity> {
    const data = await this.dataNow(app, release);
    const doubt = data === 'uncertain' || (data === 'going' && outOfTime);
    const mark: DataMark = doubt
      ? { data: 'uncertain', replicas: app.replicas }
      : { data };
    const metadata: InfrastructureOperationEntity['metadata'] = {
      ...release.metadata,
      ...mark,
    };
    if (doubt) {
      await this.operations.update(release.id, { metadata: metadata as never });
    }
    return { ...release, metadata } as InfrastructureOperationEntity;
  }

  private async dataNow(
    app: ApplicationEntity,
    release: InfrastructureOperationEntity,
  ): Promise<DataMark['data']> {
    const wentThrough = release.status === OperationStatus.COMPLETED;
    if (!wentThrough && !mayHaveRun(release)) return 'untouched';
    const { imageRef = '' } = release.metadata as { imageRef?: string };
    const pods = await this.podsOf(app);
    if (wentThrough) return dataAfter(pods, imageRef);
    return neverStarted(pods, imageRef) ? 'untouched' : 'uncertain';
  }

  /** A container that keeps failing starts over by itself, and each time it could change the data again. */
  private async holdStill(app: ApplicationEntity): Promise<void> {
    if (app.replicas === 0) return;
    try {
      await this.management.stop(app.id);
    } catch (error) {
      // Its release ended before anything was there to stop.
      if (!(error instanceof NotFoundException)) throw error;
    }
  }

  private async podsOf(app: ApplicationEntity) {
    const cluster = await this.clusters.findOne({
      where: { id: app.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error('The cluster cannot be reached.');
    }
    return this.k8s.listPodsByLabel(
      this.encryption.decrypt(cluster.kubeconfigEncrypted),
      app.k8sNamespace,
      `flui-app-id=${app.id}`,
    );
  }

  /** What an install from the catalog does once its parts run, such as replacing its first password. */
  private async finishInstalls(
    work: CopyWork,
    running: Set<string>,
  ): Promise<void> {
    for (const install of work.rows.installs) {
      if (install.status === CatalogInstallStatus.RUNNING) continue;
      const parts = work.snapshot.components.filter((c) =>
        install.applicationIds.includes(rowOf(c, work).id),
      );
      if (!parts.every((c) => running.has(c.applicationId))) continue;
      await this.catalog.finishCopy(install.id, hostsAmong(parts, work));
      install.status = CatalogInstallStatus.RUNNING;
      await this.installs.update(install.id, { status: install.status });
    }
  }
}

const isInFlight = ({ status }: InfrastructureOperationEntity): boolean =>
  status === OperationStatus.PENDING || status === OperationStatus.IN_PROGRESS;

export function versionsOf({
  snapshot,
  versions,
}: CopyWork): Map<string, ChosenVersion> {
  const chosen = chooseVersions(snapshot, versions);
  const [refused] = chosen.refused;
  if (refused) throw new CannotGoOnError(refused.reason, refused.component);
  const unbuilt = chosen.versions.find((v) => !v.image);
  if (unbuilt) {
    throw new CannotGoOnError('Its version is not built.', unbuilt.component);
  }
  return new Map(chosen.versions.map((v) => [v.applicationId, v]));
}

/** Where each of them will answer: at the root of its host, when it is there. */
function hostsAmong(
  parts: SnapshotComponent[],
  work: CopyWork,
): Record<string, string> {
  const hosts = parts.flatMap((part) => {
    const at = addressOf(part, work);
    return at ? [[rowOf(part, work).id, at.host]] : [];
  });
  return Object.fromEntries(hosts);
}

/** The one nearest to the root of its host. Null for what has none, or none yet. */
export function addressOf(
  { addresses }: SnapshotComponent,
  work: Pick<CopyWork, 'addresses'>,
): { host: string; path: string } | null {
  const [first] = [...addresses].sort((a, b) => a.path.length - b.path.length);
  const host = first && work.addresses?.[first.host.toLowerCase()];
  return host ? { host, path: first.path } : null;
}

export function rowOf(
  { name, label }: SnapshotComponent,
  { kind, rows }: CopyWork,
): ApplicationEntity {
  const called = kind === 'instance' ? name : label;
  const row = rows.applications.find((a) => a.componentName === called);
  if (!row) {
    throw new CannotGoOnError(
      'It was removed from this copy. Make another one to have it again.',
      label,
    );
  }
  return row;
}

/** With the likely reason, when nobody said what to put where the source has a secret of its own. */
function becauseOf({ env }: ApplicationEntity, reason: string): string {
  const names = pendingEnvKeys(env ?? []);
  if (!names.length) return reason;
  return `${reason.replace(/\.?$/, '.')} No value was given for ${names.join(', ')}.`;
}

const isUnwell = (
  app: ApplicationEntity,
  latest: InfrastructureOperationEntity | null,
): boolean =>
  latest?.status === OperationStatus.COMPLETED &&
  app.status !== ApplicationStatus.WAITING_FOR_ROOM;
