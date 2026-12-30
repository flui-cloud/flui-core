import { Injectable, Logger } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { BackupArtifactEntity } from '../../../backups/entities/backup-artifact.entity';
import { BackupArtifactRepository } from '../../../backups/repositories/backup-artifact.repository';
import { BackupDestinationRepository } from '../../../backups/repositories/backup-destination.repository';
import type { ContinuousBackupEngine } from '../../../backups/services/continuous-backup-engine.interface';
import { dumpTargetOf } from '../../../backups/services/dump-target.util';
import {
  assertTargetFitsArtifact,
  parseNewestArchived,
} from '../../../backups/utils/db-restore-checks.util';
import { DATA_JOB_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import {
  buildCopyWayIn,
  copyWayInName,
  isCopySpace,
} from '../../core/instance-space.manifest';
import { CannotGoOnError } from '../../executor/executor-errors';
import { InstanceJobsService, statusOf } from '../instance-jobs.service';
import { AskingPersonService } from '../real/asking-person.service';
import { assertSpaceOf, removeCopy } from '../real/copy-traces';
import { saidIn } from '../real/engines/engine-copy';
import { toldOfRoles } from '../real/copy-scripts.core';
import { jobName, tellable } from '../step-job.core';
import { engineOf, familyOf } from '../step-scripts.core';
import {
  type BringBackup,
  type ChosenBackup,
  STORAGE_GONE,
  isAvailable,
  isStored,
  ownerOf,
  placeOf,
} from './chosen-backup.core';
import { RestoredJobsService } from './restored-jobs.service';
import { giveToJob, makeCopySpace } from './copy-space';
import { ArchiveWay, ArchiveWayService } from './archive-way.service';
import { restoredObjects } from './restored-job.core';
import {
  ENDED_UNSEEN,
  NOTHING_AFTER,
  UNKNOWN_AFTER,
  whyNotRestored,
} from './restored-scripts.core';

export { imageFrom, isStored } from './chosen-backup.core';
export type { BringBackup, ChosenBackup } from './chosen-backup.core';

type Named = { name: string };

/** A job stays for a day once it is over, so one that is missing after this was there. */
const ENDED_KEPT_MS = 20 * 3600 * 1000;

/**
 * Brings what a backup holds into the database of a copy. The job runs next to
 * the original, or on another cluster in a space of its own, and never in the
 * copy, so that neither the keys of the backups nor a way out ever enter it.
 */
@Injectable()
export class RestoredDataService {
  private readonly logger = new Logger(RestoredDataService.name);

  constructor(
    private readonly k8s: KubernetesService,
    private readonly jobs: InstanceJobsService,
    private readonly person: AskingPersonService,
    private readonly artifacts: BackupArtifactRepository,
    private readonly destinations: BackupDestinationRepository,
    private readonly archives: ArchiveWayService,
    private readonly made: RestoredJobsService,
  ) {}

  /** Every backup of this database that can still be read, the newest first: what can be chosen, and nothing else. */
  async backupsOf(sourceId: string): Promise<BackupArtifactEntity[]> {
    const found = await this.artifacts.listDbArtifactsForApp(sourceId);
    return found.filter((a) => ownerOf(a) === sourceId && isStored(a));
  }

  /** What a load on another cluster has to reach, or why it cannot. */
  async wayTo(
    kubeconfig: string,
    { destinationId }: Pick<ChosenBackup, 'destinationId'>,
  ): Promise<ArchiveWay> {
    const destination = await this.destinations.findById(destinationId);
    if (!destination) throw new CannotGoOnError(STORAGE_GONE);
    return this.archives.find(kubeconfig, destination);
  }

  /** The one that was named, the last one before a moment, or the last one. Only of this database. */
  async choose(
    source: ApplicationEntity,
    wanted: { artifactId?: string; at?: Date },
    whose: {
      asked: BringBackup['asked'];
      to: Pick<BringBackup['to'], 'projectId' | 'clusterId'>;
    },
  ): Promise<ChosenBackup> {
    const { projectId, clusterId } = whose.to;
    await this.person.assertMayCopy(whose.asked, [source], {
      projectId,
      clusterId,
    });
    const { artifactId, at } = wanted;
    if (at && at.getTime() > Date.now()) {
      throw new CannotGoOnError('The moment you chose is still to come.');
    }
    const artifact = artifactId
      ? await this.artifacts.findArtifact(artifactId)
      : // As they are shown, which is without the last digits the database has of their time.
        (await this.backupsOf(source.id)).find((a) => !at || a.createdAt <= at);
    if (!artifact || ownerOf(artifact) !== source.id) {
      const until = at ? ' from before the moment you chose' : '';
      throw new CannotGoOnError(
        artifactId
          ? 'There is no such backup of this database.'
          : `There is no backup of this database${until} that can still be read.`,
      );
    }
    if (!isStored(artifact)) {
      throw new CannotGoOnError(
        'This backup is no longer in its storage. Choose a newer one.',
      );
    }
    const { destinationId } = artifact.locations.find(isAvailable);
    const engine = this.made.engineFor(artifact, source);
    try {
      assertTargetFitsArtifact(artifact, at ?? null, engine.pointInTime);
    } catch (error) {
      throw new CannotGoOnError((error as Error).message);
    }
    const beyond = at && (await this.beyondWhatWasSaved(engine, artifact, at));
    if (beyond) throw new CannotGoOnError(beyond);
    return {
      artifactId: artifact.id,
      destinationId,
      takenAt: artifact.createdAt.toISOString(),
      ...(at ? { at: at.toISOString() } : {}),
    };
  }

  /**
   * Call it until it answers what there is to tell. The first call starts the job, the others
   * look at it; the way in and the keys of the backups go when it ends, however
   * it does. Throws, every time it is asked, why nothing was loaded.
   */
  async bring(
    ask: BringBackup,
  ): Promise<'going' | { told: string; later: boolean }> {
    const { kubeconfig, run, to } = ask;
    const state = await this.jobs.stateOf(
      kubeconfig,
      placeOf(ask),
      { id: run.id, kind: 'copy' },
      [to.into.password],
      { mustAnswer: true },
    );
    if (state.is === 'going') {
      await this.keepKeysThere(ask);
      return 'going';
    }
    if (state.is === 'missing') {
      // One that ended is kept for a day: started again, it would load over
      // what the instance did with the data meanwhile.
      if (Date.now() - Date.parse(run.since) >= ENDED_KEPT_MS) {
        throw new CannotGoOnError(ENDED_UNSEEN);
      }
      await this.start(ask);
      return 'going';
    }
    const logOf = async (container: 'before' | 'fetch') =>
      state.is === 'failed' ? this.logOf(kubeconfig, ask, container) : '';
    const before = await logOf('before');
    const fetched = await logOf('fetch');
    await this.shut(ask);
    if (state.is === 'done') {
      if (saidIn(state.raw, 'DONE') === 'yes') {
        return {
          told: tellable(toldOfRoles(state.raw), [to.into.password]),
          later: !!saidIn(state.raw, 'LATER'),
        };
      }
      throw new CannotGoOnError(
        'The backup was loaded, and what the load said of itself could not be read, so it is not known whether all of it is there and it was not kept. Ask again.',
        to.app.componentName ?? to.app.name,
      );
    }
    this.logger.warn(`backup ${ask.chosen.artifactId}: ${state.reason}`);
    throw new CannotGoOnError(
      whyNotRestored(before, state.log, state.reason, fetched),
      to.app.componentName ?? to.app.name,
    );
  }

  /** Nothing of it stays, whether it was over or not. True once its last pod is gone. */
  async forget(
    ask: Pick<BringBackup, 'kubeconfig' | 'run' | 'source' | 'to'>,
  ): Promise<boolean> {
    const { kubeconfig, run, to } = ask;
    return removeCopy(this.k8s, kubeconfig, {
      id: run.id,
      from: placeOf(ask),
      to: to.namespace,
    });
  }

  private assertMayCopy({ asked, source, to }: BringBackup): Promise<void> {
    return this.person.assertMayCopy(asked, [source], {
      projectId: to.projectId,
      clusterId: to.clusterId,
    });
  }

  private async start(ask: BringBackup): Promise<void> {
    const { kubeconfig, run, to } = ask;
    await this.assertMayCopy(ask);
    const { secret, job } = restoredObjects(await this.made.jobFor(ask));
    if (isCopySpace(placeOf(ask))) await this.openSpace(ask);
    await ask.assertCurrent();
    await this.k8s.applyManifest(
      kubeconfig,
      buildCopyWayIn(to.namespace, {
        run: run.id,
        from: placeOf(ask),
        podLabels: { 'flui-app-id': to.app.id },
        port: to.into.port,
      }),
    );
    try {
      await this.k8s.createObject(kubeconfig, job);
    } catch (error) {
      if (statusOf(error) !== 409) throw error;
    }
    await giveToJob(this.k8s, kubeconfig, {
      run: run.id,
      namespace: placeOf(ask),
      secret,
    });
  }

  /** Of its own, so that whatever is in it goes with it, and closed before anything is in it. */
  private async openSpace(ask: BringBackup): Promise<void> {
    const { kubeconfig, run, to } = ask;
    const namespace = placeOf(ask);
    const way = await this.wayTo(kubeconfig, ask.chosen);
    await ask.assertCurrent();
    const beside = await dumpTargetOf(
      this.k8s,
      kubeconfig,
      to.app,
      familyOf(engineOf(to.app)),
    );
    await makeCopySpace(this.k8s, kubeconfig, {
      namespace,
      run: run.id,
      to: {
        namespace: to.namespace,
        podLabels: { 'flui-app-id': to.app.id },
        port: to.into.port,
      },
      way,
      pullsWith: (beside?.imagePullSecrets ?? []) as Named[],
    });
  }

  /** The job waits for them when Flui stopped between the two. */
  private async keepKeysThere(ask: BringBackup): Promise<void> {
    const { kubeconfig, run } = ask;
    const there = await this.k8s.getResource(
      kubeconfig,
      'Secret',
      jobName({ id: run.id, kind: 'copy' }),
      placeOf(ask),
    );
    if (there) return;
    await this.assertMayCopy(ask);
    const { secret } = restoredObjects(await this.made.jobFor(ask));
    await ask.assertCurrent();
    if (isCopySpace(placeOf(ask))) {
      await assertSpaceOf(this.k8s, kubeconfig, placeOf(ask), run.id);
    }
    await giveToJob(this.k8s, kubeconfig, {
      run: run.id,
      namespace: placeOf(ask),
      secret,
    });
  }

  /**
   * Why a moment is past what was saved, or null. One engine stops there by
   * itself and says so; another would hand back older data without a word, so
   * for that one what is not known is refused.
   */
  private async beyondWhatWasSaved(
    engine: ContinuousBackupEngine,
    artifact: BackupArtifactEntity,
    at: Date,
  ): Promise<string | null> {
    const summary = artifact.manifestSummary ?? {};
    const info = await engine
      .info(ownerOf(artifact) as string, summary)
      .catch(() => null);
    const newest = parseNewestArchived(
      info ? info.newestRecoverable : summary.newestRecoverable,
    );
    if (newest && at < newest) return null;
    if (info && newest) return NOTHING_AFTER;
    if (engine.endedBeforeTarget) return null;
    return info ? NOTHING_AFTER : UNKNOWN_AFTER;
  }

  private async shut(
    ask: Pick<BringBackup, 'kubeconfig' | 'run' | 'source' | 'to'>,
  ): Promise<void> {
    const { kubeconfig, run, to } = ask;
    await this.jobs.forgetFiles(kubeconfig, placeOf(ask), {
      id: run.id,
      kind: 'copy',
    });
    await this.k8s.deleteResource(
      kubeconfig,
      'NetworkPolicy',
      copyWayInName(run.id),
      to.namespace,
    );
  }

  private podsOf(kubeconfig: string, ask: Pick<BringBackup, 'run' | 'source'>) {
    return this.k8s.listPodsByLabel(
      kubeconfig,
      placeOf(ask),
      `${DATA_JOB_LABEL}=${ask.run.id}`,
    );
  }

  /** For why it ended only: what it prints is never shown as it is. */
  private async logOf(
    kubeconfig: string,
    ask: BringBackup,
    container: string,
  ): Promise<string> {
    const [pod] = await this.podsOf(kubeconfig, ask);
    if (!pod?.metadata?.name) return '';
    return this.k8s
      .getPodLogs(kubeconfig, pod.metadata.name, placeOf(ask), container, 200)
      .catch(() => '');
  }
}
