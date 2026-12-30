import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { BackupArtifactEntity } from '../../../backups/entities/backup-artifact.entity';
import { BackupArtifactRepository } from '../../../backups/repositories/backup-artifact.repository';
import { ContinuousBackupEngineRegistry } from '../../../backups/services/continuous-backup-engine.registry';
import {
  contentsNote,
  contentsOf,
} from '../../../backups/utils/backup-contents.util';
import { resolveRestoreIdentities } from '../../../backups/utils/db-restore-identities.util';
import {
  imageServerVersion,
  restoreVersionProblem,
  serverMajor,
} from '../../../backups/utils/engine-version.util';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import type { DataWork } from '../data-work';
import type { DataRun } from '../instance-data.core';
import type { SaidByOriginals } from '../instance-data.types';
import type { ArchiveWay } from '../restored/archive-way.service';
import { UNMEASURED } from '../restored/restored-scripts.core';
import {
  type ChosenBackup,
  RestoredDataService,
  imageFrom,
  isStored,
} from '../restored/restored-data.service';
import type { CopyFacts } from './copy-scripts.core';
import { FreshBackupsService } from './fresh-backups.service';
import { RealCopyService } from './real-copy.service';
import {
  type DataChoice,
  type NoNewBackup,
  type OfferedBackup,
  momentLabel,
  sizeLabel,
  volumeBytesOf,
  whyNoRoom,
} from './real-data.core';
import { type CopyNote, noteOf } from '../../core/copy-notes.core';

/** Enough to choose from; an older one is asked for by its id or by a moment. */
const OFFERED = 20;

/** The database an application was installed to use, where another may hold its data. */
const DECLARED = new Set(['POSTGRES_DB', 'MARIADB_DATABASE', 'MYSQL_DATABASE']);

/** Who asks for what is in a backup, and where it would go. */
export interface BackupReader {
  asked: { by: string; keyId?: string };
  to: { projectId: string; clusterId: string };
}

/** The database of the copy it would go into. */
export interface FilledBy {
  image?: string | null;
  roomBytes: number;
  /** Whether a load can be stopped before it fills the volume. */
  isMeasurable: boolean;
  /** On another cluster than the original, whose own server then opens nothing. */
  isAway: boolean;
}

/** What was written down with a backup, or would be. */
type SaysOfItself = Pick<
  BackupArtifactEntity,
  'engine' | 'engineVersion' | 'manifestSummary'
>;

/** The versions that decide whether a backup opens; empty where nobody tells. */
interface Versions {
  taken?: string | null;
  /** The server a continuous one is opened with. */
  opens?: string | null;
  copy?: string | null;
}

/** What a backup would bring, before anybody says yes to it. */
export interface BackupFacts extends CopyFacts {
  /** None for one that is still to be taken. */
  chosen?: ChosenBackup;
  /** The storage it is read from. */
  destinationId: string;
  /** False when what it takes was not written down with it: `bytes` is what is known instead, or 0. */
  isMeasured: boolean;
  /** Its size, or the version it goes into, is known only once it is loaded. */
  isUnchecked: boolean;
  noted: CopyNote[];
}

const ORIGINAL_UNREACHABLE: NoNewBackup = {
  code: 'unreachable',
  reason:
    'The cluster of the original cannot be reached, so no new backup can be taken there. Choose one that is there already.',
};

/** The backups the data of a copy may come from, and the one that was chosen on its way there. */
@Injectable()
export class BackupDataService {
  constructor(
    private readonly restored: RestoredDataService,
    private readonly copies: RealCopyService,
    private readonly artifacts: BackupArtifactRepository,
    private readonly engines: ContinuousBackupEngineRegistry,
    private readonly fresh: FreshBackupsService,
  ) {}

  /** The ones it can be filled from, the newest first. */
  async offered(applicationId: string): Promise<OfferedBackup[]> {
    const found = await this.restored.backupsOf(applicationId);
    return found.slice(0, OFFERED).map((a) => ({
      artifactId: a.id,
      takenAt: a.createdAt.toISOString(),
      storedBytes: Number(a.sizeBytes) || null,
      moments: this.reachesMoments(a),
    }));
  }

  /** Why no new one can be taken of it; null when nothing is known against it. */
  whyNoNew(
    source: ApplicationEntity,
    isReachable: boolean,
  ): Promise<NoNewBackup | null> {
    // eslint-disable-next-line sonarjs/no-selector-parameter -- an answer for an original that cannot be asked
    return isReachable
      ? this.fresh.whyNot(source)
      : Promise.resolve(ORIGINAL_UNREACHABLE);
  }

  /** The one that was asked for, and what it holds as far as it says. The original is asked only for a size. */
  async look(
    /** Of the cluster of the original. Null when it cannot be asked. */
    kubeconfig: string | null,
    source: ApplicationEntity,
    { artifactId, at }: Pick<DataChoice, 'artifactId' | 'at'>,
    label: string,
    into: FilledBy,
    reader: BackupReader,
    stack: StackSnapshot,
  ): Promise<BackupFacts> {
    const chosen = await this.restored.choose(
      source,
      { artifactId, ...(at ? { at: new Date(at) } : {}) },
      reader,
    );
    const artifact = await this.artifacts.findArtifact(chosen.artifactId);
    if (!artifact) throw goneFor(label);
    const summary = artifact.manifestSummary ?? {};
    const contents = contentsOf(summary);
    const { database } = resolveRestoreIdentities(source, summary, source.id);
    const declared =
      source.env?.find((e) => DECLARED.has(e.name))?.value ?? database;
    const isMeasured = contents?.bytes !== undefined;
    const now =
      kubeconfig && (!isMeasured || !saysVersions(source, into))
        ? await this.copies
            .look(kubeconfig, source, label, stack)
            .catch(() => null)
        : null;
    const versions = versionsOf(artifact, source, into, now?.major);
    const wrong = this.whyNotInto(artifact, versions, into);
    if (wrong) throw new CannotGoOnError(wrong, label);
    const held = contents?.database ?? database;
    const noted = [
      noteOf(
        'from_backup',
        `its data comes from the backup taken on ${momentLabel(chosen.takenAt)}${chosen.at ? `, with the changes saved since then up to ${momentLabel(chosen.at)}` : ''}. What was written later is not in the copy.`,
      ),
    ];
    const bytes = contents?.bytes ?? now?.bytes ?? 0;
    noted.push(...this.opening(artifact.engine, into, bytes));
    const about = contentsNote(summary);
    if (about) {
      noted.push(
        noteOf(contents?.tables === 0 ? 'empty_backup' : 'left_out', about),
      );
    }
    if (!isMeasured) {
      noted.push(
        now
          ? noteOf(
              'size_unknown',
              'how much it holds was not written down with this backup, so what the original takes now is shown.',
            )
          : noteOf(
              'size_unknown',
              'how much it holds was not written down with this backup, and the original does not say what it takes now.',
            ),
      );
    }
    return {
      chosen,
      destinationId: chosen.destinationId,
      database: held,
      own: held !== declared,
      tables: contents?.tables ?? now?.tables ?? 0,
      bytes,
      isMeasured,
      isUnchecked: !isMeasured || !isCompared(versions),
      major: serverMajor(versions.taken)?.toString() ?? null,
      leftOut: [],
      noted,
    };
  }

  /** What a backup taken now would hold: what the original does, which has to answer. */
  async lookAtNew(
    kubeconfig: string | null,
    source: ApplicationEntity,
    label: string,
    into: FilledBy,
    stack: StackSnapshot,
  ): Promise<BackupFacts> {
    const { policy, destinationId } = await this.fresh.planOf(source, label);
    if (!kubeconfig) {
      throw new CannotGoOnError(ORIGINAL_UNREACHABLE.reason, label);
    }
    const now = await this.copies.look(kubeconfig, source, label, stack);
    const taken: SaysOfItself = {
      engine: policy.engine,
      engineVersion: now.major,
      manifestSummary: {
        contents: { bytes: now.bytes },
        origin: { image: source.imageRef },
      },
    };
    const versions = versionsOf(taken, source, into, now.major);
    const wrong = this.whyNotInto(taken, versions, into);
    if (wrong) throw new CannotGoOnError(wrong, label);
    return {
      ...now,
      destinationId,
      isMeasured: true,
      isUnchecked: !isCompared(versions),
      noted: [
        noteOf(
          'from_backup',
          'a new backup of it is taken first, and its data comes from there. What is written after that is not in the copy.',
        ),
        noteOf(
          'oldest_backup_may_go',
          'the new backup stays among those of the original: it takes room in their storage, and the oldest may go for it as after any other.',
        ),
        ...this.opening(policy.engine, into, now.bytes),
      ],
    };
  }

  /** What it takes to open one that is made of the files of a server. */
  private opening(
    engine: string,
    { isAway }: FilledBy,
    bytes: number,
  ): CopyNote[] {
    if (this.engines.forEngine(engine).dumpReader) return [];
    return [
      noteOf(
        'needs_room',
        `this backup is opened ${isAway ? 'on the cluster of the copy' : 'next to the original'} before it is loaded, which takes ${bytes ? `at least ${sizeLabel(bytes)}` : 'as much as it holds'} on the disk of a server meanwhile.`,
      ),
    ];
  }

  wayTo(
    kubeconfig: string,
    facts: Pick<BackupFacts, 'destinationId'>,
  ): Promise<ArchiveWay> {
    return this.restored.wayTo(kubeconfig, facts);
  }

  /** Asked before anything of a copy is thrown away for it. */
  async assertFits(
    { instance, work }: DataWork,
    /** As for `look`. */
    kubeconfig: string | null,
    { artifactId, destinationId }: ChosenBackup,
    source: ApplicationEntity,
    into: ApplicationEntity,
    label: string,
    {
      said,
      isNew,
    }: {
      /** Written here once: an original that stops answering later changes nothing. */
      said: SaidByOriginals['of'];
      /** Taken for this copy: it holds what the original does. */
      isNew: boolean;
    },
  ): Promise<void> {
    const artifact = await this.artifacts.findArtifact(artifactId);
    if (!artifact || !isStored(artifact, destinationId)) throw goneFor(label);
    const filled: FilledBy = {
      image: into.imageRef,
      roomBytes: volumeBytesOf(into.volumes),
      isMeasurable: this.copies.isMeasurable(into),
      isAway: source.clusterId !== instance.clusterId,
    };
    const written = contentsOf(artifact.manifestSummary);
    const isAsked = isNew && written?.bytes === undefined;
    const now =
      said[label] ||
      (kubeconfig && (isAsked || !saysVersions(source, filled))
        ? await this.copies
            .look(kubeconfig, source, label, work.snapshot)
            .catch(() => null)
        : null);
    if (now) said[label] = { bytes: now.bytes, major: now.major };
    const versions = versionsOf(artifact, source, filled, now?.major);
    const contents =
      isAsked && now ? { ...written, bytes: now.bytes } : written;
    const wrong = this.whyNotInto(
      {
        engine: artifact.engine,
        engineVersion: artifact.engineVersion,
        manifestSummary: { ...artifact.manifestSummary, contents },
      },
      versions,
      filled,
    );
    if (wrong) throw new CannotGoOnError(wrong, label);
    const isMeasured = contents?.bytes !== undefined;
    if (instance.realData.uncheckedBackups) return;
    if (isMeasured && isCompared(versions)) return;
    throw new CannotGoOnError(
      'Whether its backup fits can no longer be told, so nothing was changed. Ask for its data again to see what is known of it now.',
      label,
    );
  }

  /** Why it cannot go in, as far as what was written down with it tells. */
  private whyNotInto(
    { engine, manifestSummary }: SaysOfItself,
    { taken, opens, copy }: Versions,
    { roomBytes, isMeasurable, isAway }: FilledBy,
  ): string | null {
    const isDump = !!this.engines.forEngine(engine).dumpReader;
    const unopened = restoreVersionProblem({
      engine,
      backup: taken,
      server: opens,
      loadedAsDump: isDump,
    });
    if (unopened) return unopened;
    const [from, runs] = [taken, copy].map(serverMajor);
    if (from && runs && runs < from) {
      return `This backup was taken from version ${from} of the database and the copy runs version ${runs}, which is older and cannot take its data. ${isAway ? 'Choose a backup of an older version, or let it start empty' : 'Choose another backup, or copy the data as it is now'}.`;
    }
    const { bytes } = contentsOf(manifestSummary) ?? {};
    if (bytes === undefined) {
      return isDump && !isMeasurable ? UNMEASURED : null;
    }
    const full = whyNoRoom(bytes, roomBytes);
    return (
      full &&
      `This backup holds ${full} Choose a smaller one, or give the database of the original a bigger volume first.`
    );
  }

  /**
   * Starts it, or looks at it. What became of it is written down at once: one
   * that is over must never be asked about again. True while it goes on.
   */
  async bring(
    w: DataWork,
    run: DataRun,
    database: SnapshotComponent,
    source: ApplicationEntity,
  ): Promise<boolean> {
    const { instance, kubeconfig, namespace } = w;
    try {
      const state = await this.restored.bring({
        kubeconfig,
        run: { id: run.id, since: run.startedAt, place: run.place },
        chosen: run.backup,
        source,
        asked: instance.realData,
        to: {
          projectId: instance.projectId,
          clusterId: instance.clusterId,
          namespace,
          app: rowOf(database, w.work),
          ...this.copies.fillable(w, database),
        },
        assertCurrent: w.work.assertCurrent,
      });
      if (state === 'going') {
        if (run.state !== 'running') {
          run.state = 'running';
          await w.save();
        }
        return true;
      }
      run.state = 'done';
      if (state.later) run.later = true;
      run.log =
        `From the backup taken on ${momentLabel(run.backup.takenAt)}${run.backup.at ? `, as it was on ${momentLabel(run.backup.at)}` : ''}. ${state.told}`.trim();
    } catch (error) {
      if (!(error instanceof CannotGoOnError)) throw error;
      run.state = 'failed';
      run.reason = error.message.replace(/^"[^"]*": /, '');
    }
    run.endedAt = new Date().toISOString();
    await w.save();
    return false;
  }

  private reachesMoments({ engine }: BackupArtifactEntity): boolean {
    try {
      return this.engines.forEngine(engine).pointInTime !== false;
    } catch {
      return false;
    }
  }
}

/** Whether the images tell their versions, or the original has to. */
const saysVersions = (
  { imageRef }: ApplicationEntity,
  { image }: FilledBy,
): boolean => !!imageServerVersion(imageRef) && !!imageServerVersion(image);

/** `runs` is what the original says it runs: the copy runs it too when it has the same image. */
const versionsOf = (
  artifact: SaysOfItself,
  { imageRef }: ApplicationEntity,
  { image, isAway }: FilledBy,
  runs: string | null | undefined,
): Versions => {
  const original = imageServerVersion(imageRef);
  const taken = artifact.engineVersion ?? original;
  const copy = imageServerVersion(image) ?? (image === imageRef ? runs : null);
  if (!isAway) return { taken, opens: original ?? runs, copy };
  const isItsOwn = image && imageFrom(artifact, image) !== image;
  return { taken, opens: isItsOwn ? taken : copy, copy };
};

const isCompared = ({ taken, opens, copy }: Versions): boolean =>
  [taken, opens, copy].every((v) => serverMajor(v) !== null);

const goneFor = (label: string) =>
  new CannotGoOnError(
    'The backup that was chosen is no longer in its storage. Choose another one.',
    label,
  );
