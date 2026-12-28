import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { repositoryOf } from '../../../../common/utils/image-repository';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { BackupArtifactEntity } from '../../../backups/entities/backup-artifact.entity';
import type { BackupDestinationEntity } from '../../../backups/entities/backup-destination.entity';
import { ArtifactLocationState } from '../../../backups/enums/artifact-location-state.enum';
import type { BackupOrigin } from '../../../backups/services/backup-origin.service';
import { BackupEngineClass } from '../../../backups/enums/backup-engine-class.enum';
import { BackupArtifactRepository } from '../../../backups/repositories/backup-artifact.repository';
import { BackupDestinationRepository } from '../../../backups/repositories/backup-destination.repository';
import { ContinuousBackupEngineRegistry } from '../../../backups/services/continuous-backup-engine.registry';
import type { ContinuousBackupEngine } from '../../../backups/services/continuous-backup-engine.interface';
import {
  DumpTarget,
  dumpTargetOf,
} from '../../../backups/services/dump-target.util';
import { DumpFamily } from '../../../backups/services/logical-dump.util';
import { contentsOf } from '../../../backups/utils/backup-contents.util';
import {
  assertTargetFitsArtifact,
  parseNewestArchived,
} from '../../../backups/utils/db-restore-checks.util';
import {
  imageServerVersion,
  serverMajor,
} from '../../../backups/utils/engine-version.util';
import { isBehindFerretDb } from '../../../backups/utils/restore-entry.util';
import { DATA_JOB_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { resolveRestoreIdentities } from '../../../backups/utils/db-restore-identities.util';
import {
  buildCopyWayIn,
  copyWayInName,
  isCopySpace,
} from '../../core/instance-space.manifest';
import { CannotGoOnError } from '../../executor/executor-errors';
import { InstanceJobsService, statusOf } from '../instance-jobs.service';
import { AskingPersonService } from '../real/asking-person.service';
import type { CopyJob } from '../real/copy-scripts.core';
import { assertSpaceOf, removeCopy } from '../real/copy-traces';
import { giveToJob, makeCopySpace } from './copy-space';
import type { RealDataRequest } from '../real/real-data.core';
import { saidIn } from '../real/engines/engine-copy';
import { volumeBytesOf } from '../real/real-data.core';
import { jobName } from '../step-job.core';
import { engineOf, familyOf } from '../step-scripts.core';
import { ArchiveWay, ArchiveWayService } from './archive-way.service';
import { RestoredJob, restoredObjects } from './restored-job.core';
import {
  DumpFacts,
  ENDED_UNSEEN,
  NOTHING_AFTER,
  UNKNOWN_AFTER,
  baseEnv,
  baseFiles,
  dumpEnv,
  dumpFetches,
  dumpFiles,
  layDown,
  whyNotRestored,
} from './restored-scripts.core';

const STORAGE_GONE = 'The storage of this backup was removed.';

type Named = { name: string };

const GIB = 1024 ** 3;
/** Set aside for a backup whose size nobody knows: as much as any container may take. */
const MOST_UNMEASURED = 8 * GIB;
/** A job stays for a day once it is over, so one that is missing after this was there. */
const ENDED_KEPT_MS = 20 * 3600 * 1000;
/** Where a highly available PostgreSQL keeps its data, which has no volume of the application. */
const POSTGRES_VOLUME = '/var/lib/postgresql/data';

/** Which backup, once and for all: it is written down before anything is read. */
export interface ChosenBackup {
  artifactId: string;
  destinationId: string;
  /** When it was taken. */
  takenAt: string;
  /** The moment it is brought forward to; without one, the data is as it was saved. */
  at?: string;
}

export interface BringBackup {
  /** Of the cluster of the copy, which is where it is loaded from. */
  kubeconfig: string;
  /**
   * Written down before the first call, with the time it was: the same one
   * picks up what an API that died left going.
   */
  run: {
    id: string;
    since: string;
    /** The space it runs in: the one of the original, or for one on another cluster a space of its own. */
    place?: string;
  };
  chosen: ChosenBackup;
  source: ApplicationEntity;
  asked: Pick<RealDataRequest, 'by' | 'keyId'>;
  to: {
    projectId: string;
    clusterId: string;
    namespace: string;
    /** The database of the instance: it takes what its label finds, on its own port. */
    app: ApplicationEntity;
    into: CopyJob['into'];
    mostBytes: number;
    own?: CopyJob['own'];
  };
  /** Asked before anything is written, so that a worker that was overtaken starts nothing. */
  assertCurrent: () => Promise<void>;
}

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
    private readonly engines: ContinuousBackupEngineRegistry,
    private readonly archives: ArchiveWayService,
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
      throw new CannotGoOnError(
        artifactId
          ? 'There is no such backup of this database.'
          : `There is no backup of this database${at ? ' from before the moment you chose' : ''} that can still be read.`,
      );
    }
    if (!isStored(artifact)) {
      throw new CannotGoOnError(
        'This backup is no longer in its storage. Choose a newer one.',
      );
    }
    const { destinationId } = artifact.locations.find(isAvailable);
    const engine = this.engineFor(artifact, source);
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
   * Call it until it answers `done`. The first call starts the job, the others
   * look at it; the way in and the keys of the backups go when it ends, however
   * it does. Throws, every time it is asked, why nothing was loaded.
   */
  async bring(ask: BringBackup): Promise<'going' | 'done'> {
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
      if (saidIn(state.raw, 'DONE') === 'yes') return 'done';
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
    const { secret, job } = restoredObjects(await this.jobFor(ask));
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
    const { secret } = restoredObjects(await this.jobFor(ask));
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

  private async jobFor(ask: BringBackup): Promise<RestoredJob> {
    const { kubeconfig, run, chosen, source, to } = ask;
    const artifact = await this.artifacts.findArtifact(chosen.artifactId);
    const destination = await this.destinations.findById(chosen.destinationId);
    if (!artifact?.engineRef || ownerOf(artifact) !== source.id) {
      throw new CannotGoOnError(
        'The backup that was chosen is no longer there. Choose another one.',
      );
    }
    if (!destination) {
      throw new CannotGoOnError(STORAGE_GONE);
    }
    const engine = this.engineFor(artifact, source);
    const family = familyOf(engineOf(source));
    if (!family) {
      throw new CannotGoOnError('Flui cannot load the backups of this engine.');
    }
    const copy: CopyJob = {
      id: run.id,
      into: to.into,
      mostBytes: to.mostBytes,
      own: to.own,
      ha: !!source.databaseHa,
    };
    const namespace = placeOf(ask);
    const isAway = isCopySpace(namespace);
    // Away from the original nothing is asked of it: it may be stopped, or its cluster off.
    const beside = isAway ? to.app : source;
    const installed = installedImage(beside);
    if (!installed) {
      throw new CannotGoOnError(
        'Flui does not know which image the original was installed with, so it cannot open this backup.',
      );
    }
    const running = await dumpTargetOf(
      this.k8s,
      kubeconfig,
      beside,
      family,
    ).catch(() => null);
    const facts = factsOf(artifact, source, family);
    const common = {
      run: run.id,
      namespace,
      // The servers of a highly available one run an image that opens no backup.
      image: imageFrom(
        // A dump is read by the tools of the server it goes into; only the files of a server need one like it.
        isAway && !engine.dumpReader && artifact,
        (!beside.databaseHa && running?.image) || installed,
      ),
      imagePullSecrets: running?.imagePullSecrets ?? [],
      tolerations: running?.tolerations ?? [],
    };
    if (engine.dumpReader) {
      const reader = await engine.dumpReader({
        sourceAppId: source.id,
        engineRef: artifact.engineRef,
        destination,
      });
      const hasDescription = !!reader.FLUI_REMOTE_DATABASE;
      const held = { ...facts, hasDescription };
      return {
        ...common,
        fetches: dumpFetches(family, held),
        files: dumpFiles(family, copy, held),
        env: dumpEnv(copy, facts),
        reader,
      };
    }
    const { needs, asks } = await this.roomToOpen(
      source,
      isAway ? null : running,
      facts.bytes ?? 0,
      artifact.manifestSummary?.origin,
    );
    return {
      ...common,
      ...this.opened(family, common.image),
      files: baseFiles(family, copy),
      env: {
        ...baseEnv(family, copy, facts, randomBytes(18).toString('hex')),
        FLUI_SCRATCH_KB: String(Math.ceil(needs / 1024)),
      },
      reader: this.baseReader(engine, artifact, destination, source.id, chosen),
      scratch: {
        asks,
        most: Math.max(needs, volumeBytesOf(source.volumes)) * 2 + GIB,
      },
    };
  }

  /**
   * What the original takes, now or when the backup was taken, and the changes
   * replayed on it. All of its volume when nobody measured it: that much is
   * looked for on the server, but no server is asked to set it aside.
   */
  private async roomToOpen(
    source: ApplicationEntity,
    running: DumpTarget | null,
    bytes: number,
    was: BackupOrigin = {},
  ): Promise<{ needs: number; asks: number }> {
    const folders = (source.volumes ?? [])
      .map((v) => v.mountPath)
      .filter(Boolean);
    const used = running
      ? await this.k8s
          .execInPod(
            running.kubeconfig,
            running.namespace,
            running.labelSelector,
            running.container,
            [
              'sh',
              '-c',
              'du -skc "$@" 2>/dev/null | tail -n 1 | cut -f 1',
              'sh',
              ...(folders.length ? folders : [POSTGRES_VOLUME]),
            ],
          )
          .then((out) => Number.parseInt(out, 10) * 1024 || 0)
          .catch(() => 0)
      : 0;
    const measured = used || was.usedBytes || 0;
    const known =
      measured || was.volumeBytes || volumeBytesOf(source.volumes) || 10 * GIB;
    const needs = Math.max(known, bytes) + GIB;
    return { needs, asks: measured ? needs : Math.min(needs, MOST_UNMEASURED) };
  }

  /** What lays the files of a base down: the image of the database itself, or its companion. */
  private opened(family: DumpFamily, image: string) {
    return family.name === 'postgres'
      ? { before: { image, command: layDown('flui-entrypoint.sh true') } }
      : {
          before: {
            image: process.env.MARIADB_SHIPPER_IMAGE?.trim(),
            command: layDown('/usr/local/bin/restore.sh'),
          },
        };
  }

  private baseReader(
    engine: ContinuousBackupEngine,
    artifact: BackupArtifactEntity,
    destination: BackupDestinationEntity,
    sourceId: string,
    { at }: ChosenBackup,
  ): Record<string, string> {
    const summary = artifact.manifestSummary ?? {};
    return engine.buildRestoreEnv(
      sourceId,
      destination,
      at ? new Date(at) : undefined,
      at ? undefined : artifact.engineRef,
      summary.generation as string | undefined,
      summary,
    );
  }

  private engineFor(
    artifact: BackupArtifactEntity,
    source: ApplicationEntity,
  ): ContinuousBackupEngine {
    if (isBehindFerretDb(installedImage(source))) {
      throw new CannotGoOnError(
        'Flui cannot load a backup of the PostgreSQL behind FerretDB into another one.',
      );
    }
    // Those from before the engine was written down are all of PostgreSQL.
    const family = familyOf(engineOf(source))?.name;
    if (!(artifact.engine ?? 'postgres').startsWith(`${family}`)) {
      throw new CannotGoOnError(
        'This backup is of another kind of database than the original is now.',
      );
    }
    const engine = this.engines.forEngine(artifact.engine);
    const problem = engine.restoreProblem?.();
    if (problem) throw new CannotGoOnError(problem);
    return engine;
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

const placeOf = ({
  run,
  source,
}: Pick<BringBackup, 'run' | 'source'>): string =>
  run.place ?? source.k8sNamespace;

const isAvailable = ({ state }: { state: string }): boolean =>
  state === ArtifactLocationState.AVAILABLE;

/** Whether it can still be read, there or anywhere. */
export const isStored = (
  { locations, metadata }: BackupArtifactEntity,
  destinationId?: string,
): boolean =>
  !metadata?.plaintextRetiredAt &&
  !!locations?.some(
    (l) =>
      isAvailable(l) && (!destinationId || l.destinationId === destinationId),
  );

const installedImage = ({
  imageRef,
  sourceConfig,
}: ApplicationEntity): string | undefined =>
  imageRef ||
  (sourceConfig?.type === 'docker_image' ? sourceConfig.imageRef : undefined);

/**
 * What opens it: the image its server ran, when the copy runs one of the same
 * repository and so can download it, and otherwise that of the copy.
 */
export const imageFrom = (
  artifact: Pick<BackupArtifactEntity, 'manifestSummary'> | false,
  beside: string,
): string => {
  const { image } = (artifact && artifact.manifestSummary?.origin) || {};
  return image && repositoryOf(image) === repositoryOf(beside) ? image : beside;
};

const ownerOf = (artifact: BackupArtifactEntity): unknown =>
  artifact.engineClass === BackupEngineClass.DATABASE
    ? artifact.manifestSummary?.applicationId
    : undefined;

function factsOf(
  artifact: BackupArtifactEntity,
  source: ApplicationEntity,
  family: DumpFamily,
): DumpFacts {
  const summary = artifact.manifestSummary ?? {};
  const { user, database } = resolveRestoreIdentities(
    source,
    summary,
    source.id,
  );
  const contents = contentsOf(summary);
  const declared =
    source.env?.find((e) =>
      (family.name === 'postgres'
        ? ['POSTGRES_DB']
        : ['MARIADB_DATABASE', 'MYSQL_DATABASE']
      ).includes(e.name),
    )?.value ?? database;
  return {
    user,
    declared,
    database: contents?.database ?? database,
    bytes: contents?.bytes ?? null,
    major:
      serverMajor(
        artifact.engineVersion ?? imageServerVersion(installedImage(source)),
      )?.toString() ?? null,
  };
}
