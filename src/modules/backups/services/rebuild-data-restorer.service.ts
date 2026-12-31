import { Injectable, Logger } from '@nestjs/common';
import {
  type ContinuousBackupEngine,
  LoadNotSeenError,
  LoadedBeforeError,
  type LoadedDump,
  UnusableBackupError,
} from './continuous-backup-engine.interface';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { databaseHaServes } from '../../postgres-ha/postgres-ha.types';
import { claimNameForVolume } from '../../applications/services/application-manifest-generator.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { BackupPolicyRepository } from '../repositories/backup-policy.repository';
import { BackupArtifactRepository } from '../repositories/backup-artifact.repository';
import { BackupDestinationRepository } from '../repositories/backup-destination.repository';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { ArtifactLocationState } from '../enums/artifact-location-state.enum';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { ContinuousBackupEngineRegistry } from './continuous-backup-engine.registry';
import { DestinationRole } from '../enums/destination-role.enum';
import { BackupDestinationsService } from './backup-destinations.service';
import {
  imageServerVersion,
  restoreVersionProblem,
  uncheckedVersionNote,
} from '../utils/engine-version.util';
import {
  cryptEnv,
  isCryptSummary,
  restorePasswords,
} from '../utils/rclone-crypt.util';
import { contentsOf } from '../utils/backup-contents.util';
import { isLastBackup } from '../utils/last-backup.util';
import {
  FERRETDB_CHOICE,
  FerretDbChoice,
  FerretDbDump,
  Held,
  UnreadDump,
  chooseSource,
  choiceOf,
  dataVolumeOf,
  pendingChoice,
  wasAtRest,
} from '../utils/ferretdb-source.util';
import {
  DatabaseCopy,
  DatabaseDump,
  OwnBackup,
  WHICH_VOLUME,
  chooseDatabaseSource,
  isDataSince,
  notLoadedOver,
  notUsed,
} from '../utils/database-source.util';
import {
  NO_NAMES,
  isBehindFerretDb,
  namesIn,
} from '../utils/restore-entry.util';
import {
  KopiaS3Location,
  KopiaSnapshotRecord,
  kopiaLocation,
  kopiaRestorePassword,
} from '../utils/kopia-repository.util';
import {
  PodRestore,
  emptyDatabase,
  RESTORE_CRYPT_PREFIX,
  RestoredWith,
  clearRestoreDeclaration,
  databaseDumpOutcome,
  emptyPodRestore,
  noVolumeCopyReason,
  kopiaRestoreInitContainer,
  rcloneRestoreInitContainer,
  takenOn,
  volumeCopyRoute,
  withEngineRestoreEnv,
  withKopiaRestoreEnv,
  withRcloneRestoreEnv,
  withRestoreInits,
} from '../utils/rebuild-restore.util';

const labelOf = ({ engineRef, createdAt }: BackupArtifactEntity): string =>
  `the dump${engineRef ? ` ${engineRef}` : ''}${takenOn(createdAt)},`;

/** What came of a load, and whether the choice is over with it. */
interface Ended {
  said: string;
  isLoaded: boolean;
}

class DumpNotLoaded extends Error {
  constructor(
    message: string,
    readonly cause: unknown,
  ) {
    super(message);
  }
}

const holdsNone = ({ documents }: FerretDbDump): boolean => documents === 0;

const loadedBefore = (
  { engineRef }: LoadedBeforeError,
  dumps: FerretDbDump[],
): Ended => ({
  said: `database: the dump ${engineRef} was already loaded into it`,
  isLoaded:
    dumps.find(({ artifact }) => artifact.engineRef === engineRef)
      ?.documents !== 0,
});

/** Nobody is told that it is done when the dump it was to come back from was not loaded. */
function nothingToLoad(chosen: FerretDbChoice | undefined): null {
  if (!chosen?.artifactId || chosen.loaded) return null;
  throw new Error(
    'the dump this database was to come back from can no longer be read, so the database is running without it',
  );
}

/** What is written of a rebuild that begins, with what is still to be remembered of the one before. */
function choiceAfter(
  metadata: ApplicationEntity['metadata'],
  from: FerretDbChoice['from'] | null,
  artifactId: string | undefined,
  note: string,
): FerretDbChoice | undefined {
  const unfinished = pendingChoice(metadata);
  if (!from) return unfinished;
  const taken = [unfinished?.artifactId, unfinished?.kept];
  if (unfinished?.isDoubtful) taken.reverse();
  const kept = taken.find((id) => id && id !== artifactId);
  const unusable = choiceOf(metadata)?.unusable?.filter(
    (id) => id !== artifactId,
  );
  return {
    from,
    at: unfinished?.at ?? new Date().toISOString(),
    ...(artifactId ? { artifactId } : {}),
    ...(kept ? { kept } : {}),
    ...(unusable?.length ? { unusable } : {}),
    ...(note ? { note } : {}),
  };
}

/** Whether it is known not to be in its bucket any more. */
const isGone = ({ locations }: BackupArtifactEntity): boolean => {
  const primary = locations?.find((l) => l.role === DestinationRole.PRIMARY);
  return (
    primary?.state === ArtifactLocationState.EXPIRED ||
    primary?.state === ArtifactLocationState.MISSING
  );
};

export type { RestoredWith } from '../utils/rebuild-restore.util';

/**
 * Declares the recovery on the application row so the workload is born reading
 * it: a database boots recovering, a volume is filled by an init container
 * before the application's container may start.
 *
 * A Job filling a claim the deploy then adopts was rejected: it would bind the
 * volume to its own node while the deploy picks another, leaving the pod
 * Pending forever on a node-affinity conflict. One pod is one node.
 */
@Injectable()
export class RebuildDataRestorer {
  private readonly logger = new Logger(RebuildDataRestorer.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly appRepo: Repository<ApplicationEntity>,
    private readonly policyRepo: BackupPolicyRepository,
    private readonly artifactRepo: BackupArtifactRepository,
    private readonly destRepo: BackupDestinationRepository,
    private readonly engines: ContinuousBackupEngineRegistry,
    private readonly encryption: EncryptionService,
    private readonly destinations: BackupDestinationsService,
  ) {}

  /**
   * A list rather than a verdict: an application can be a database with an
   * uploads directory beside it, and one answer hides whichever half failed.
   */
  async restoreInto(
    app: ApplicationEntity,
    _to: ClusterEntity,
  ): Promise<RestoredWith[]> {
    this.clearPreviousAttempt(app);
    const outcomes = await this.decide(app, false);
    await this.appRepo.save(app);
    return outcomes;
  }

  /** The same decision without writing anything, so the plan cannot drift
   * from what the rebuild does. */
  async preview(app: ApplicationEntity): Promise<RestoredWith[]> {
    return this.decide(app, true);
  }

  private async decide(
    app: ApplicationEntity,
    dryRun: boolean,
  ): Promise<RestoredWith[]> {
    if (isBehindFerretDb(app.imageRef)) {
      return this.decideFerretDb(app, dryRun);
    }
    const policy = await this.policyRepo.findDbPolicyForApp(app.id);
    if (!policy) return this.prepareVolumes(app, false, dryRun);
    return this.decideDatabase(app, policy, dryRun);
  }

  /**
   * By its own backup or by a copy of its volume, and never by both: a dump
   * loaded over a filled volume takes it back to the day of the dump, and a
   * PostgreSQL that finds its files there does not read its continuous backup.
   */
  private async decideDatabase(
    app: ApplicationEntity,
    policy: BackupPolicyEntity,
    dryRun: boolean,
  ): Promise<RestoredWith[]> {
    const own = await this.ownBackup(app, policy);
    const since = pendingChoice(app.metadata)?.at;
    const volume = dataVolumeOf(app);
    const copies = volume ? await this.databaseCopies(app, volume, since) : [];
    const isUsable = !!own.artifact && !own.why;
    const dumps =
      isUsable && !own.engine.loadIntoRestored
        ? []
        : await this.databaseDumps(app, own, since);
    const readable = { dumps, copies, since: since && new Date(since) };
    let chosen = chooseDatabaseSource(readable);

    if (chosen.from === 'volume' && dumps.length > 0) {
      const { copy } = chosen;
      const byDump = chooseDatabaseSource({ ...readable, copies: [] });
      const emptied =
        !byDump.isDoubtful && (await this.emptiedBy(app, volume.name, copy));
      if (emptied) {
        chosen = byDump;
        chosen.left.push(
          `${copy.label} is newer and is not used, because the copy of the volume ${emptied} is in a different destination and would not come back with it`,
        );
      }
    }
    const isFromCopy =
      chosen.from === 'volume' &&
      (dumps.length > 0 || (chosen.copy.isSure && !isUsable));
    if (isFromCopy) {
      return this.fromCopy(app, volume.name, chosen, own.why, dryRun);
    }

    const notes = chosen.dump ? chosen.notes : [];
    const backup: OwnBackup = chosen.dump ?? own;
    const isContinuous = !!backup.artifact && !backup.engine.loadIntoRestored;
    const database = backup.artifact
      ? this.prepareDatabase(app, backup, dryRun)
      : emptyDatabase(own.why);
    const isBack = database.kind === 'database';
    // A dump nobody can find is no reason to leave out the only copy there is.
    const isLeft = copies.length > 0 && (isBack || isContinuous);
    const left = chosen.dump ? chosen.left : copies.slice(0, 1).map(notUsed);
    const volumes = await this.prepareVolumes(
      app,
      true,
      dryRun,
      isLeft
        ? {
            name: volume.name,
            why: `the database ${isBack ? 'comes back' : 'cannot come back'} from its own backup, and ${left.join(', and ')}`,
          }
        : undefined,
    );
    if (isBack && !volume && volumes.some(({ kind }) => kind === 'volume')) {
      notes.push(
        isContinuous
          ? `${WHICH_VOLUME}: if a copy of one brought its files back, the continuous backup is not read`
          : `${WHICH_VOLUME}: if a copy of one brought its files back, the dump is loaded over them`,
      );
    }
    const note = notes.join(', and ');
    if (!dryRun) {
      this.recordChoice(
        app,
        isBack && (!isContinuous || note) ? 'dump' : null,
        isContinuous ? undefined : backup.artifact?.id,
        note,
        { isOver: isContinuous, isDoubtful: chosen.isDoubtful },
      );
    }
    return [
      database.kind === 'database' && note
        ? { ...database, from: `${database.from}; ${note}` }
        : database,
      ...volumes,
    ];
  }

  private async fromCopy(
    app: ApplicationEntity,
    volumeName: string,
    { copy, notes, left }: ReturnType<typeof chooseDatabaseSource>,
    why: string | undefined,
    dryRun: boolean,
  ): Promise<RestoredWith[]> {
    const note = [
      ...(why ? [`used because ${why}`] : []),
      ...notes,
      ...left,
    ].join(', and ');
    if (!dryRun) {
      this.recordChoice(
        app,
        'volume',
        copy.artifact.id,
        `${copy.label} ${note}`,
      );
    }
    const volumes = await this.prepareVolumes(
      app,
      true,
      dryRun,
      undefined,
      volumeName,
      copy.artifact,
    );
    return volumes.map((v) =>
      v.kind === 'volume' && v.what === volumeName
        ? { ...v, from: `${v.from}; ${note}` }
        : v,
    );
  }

  /** One set of storage variables serves the whole pod, and the data goes first: whose copy would then be left out. */
  private async emptiedBy(
    app: ApplicationEntity,
    first: string,
    { artifact }: DatabaseCopy,
  ): Promise<string | undefined> {
    const without = await this.prepareVolumes(app, true, true, {
      name: first,
      why: '',
    });
    const beside = await this.prepareVolumes(
      app,
      true,
      true,
      undefined,
      first,
      artifact,
    );
    return without.find(
      ({ kind, what }) =>
        kind === 'volume' &&
        beside.find((v) => v.what === what)?.kind === 'empty',
    )?.what;
  }

  /** The newest, and the newest from before a rebuild that did not end. */
  private async databaseCopies(
    app: ApplicationEntity,
    volume: NonNullable<ApplicationEntity['volumes']>[number],
    since: string | undefined,
  ): Promise<DatabaseCopy[]> {
    const pending = pendingChoice(app.metadata);
    const kept = [pending?.artifactId, pending?.kept].filter(Boolean);
    const newest = await this.copyOfVolume(app, volume);
    const before =
      since && (!newest || new Date(newest.at) > new Date(since))
        ? await this.copyOfVolume(app, volume, {
            before: new Date(since),
            kept,
          })
        : undefined;
    return [newest, before].filter(Boolean).map((copy) => ({
      ...copy,
      isSure: copy.isSure && !databaseHaServes(app.databaseHa),
    }));
  }

  /** More than the newest only when that one may be of a database without its data. */
  private async databaseDumps(
    app: ApplicationEntity,
    own: OwnBackup,
    since: string | undefined,
  ): Promise<DatabaseDump[]> {
    const listed = since
      ? (await this.artifactRepo.listDbArtifactsForApp(app.id)).filter(
          (a) => !a.metadata?.plaintextRetiredAt && !isLastBackup(a),
        )
      : own.artifact && !own.why
        ? [own.artifact]
        : [];
    const dumps: DatabaseDump[] = [];
    for (const artifact of listed) {
      if (isGone(artifact) || !artifact.engineRef) continue;
      const destination = await this.destinationOf(artifact.locations);
      if (!destination) continue;
      const engine = this.engines.forEngine(
        artifact.engine ?? own.engine?.engine,
      );
      if (!engine.loadIntoRestored) continue;
      dumps.push({
        artifact,
        destination,
        engine,
        at: artifact.createdAt,
        isSure: true,
        label: labelOf(artifact),
      });
    }
    return dumps;
  }

  private recordChoice(
    app: ApplicationEntity,
    from: FerretDbChoice['from'] | null,
    artifactId: string | undefined,
    note: string,
    {
      isOver,
      isDoubtful,
    }: {
      /** Its data is there once it starts, so nothing is waited for any more. */
      isOver?: boolean;
      isDoubtful?: boolean;
    } = {},
  ): void {
    const unfinished = isOver ? undefined : pendingChoice(app.metadata);
    const choice = from
      ? {
          ...choiceAfter(isOver ? null : app.metadata, from, artifactId, note),
          ...(isDoubtful ? { isDoubtful } : {}),
        }
      : unfinished && {
          from: 'dump' as const,
          at: unfinished.at,
          kept: unfinished.artifactId ?? unfinished.kept,
        };
    if (!choice && !choiceOf(app.metadata)) return;
    app.metadata = {
      ...app.metadata,
      [FERRETDB_CHOICE]: choice,
    } as unknown as ApplicationEntity['metadata'];
  }

  private async ownBackup(
    app: ApplicationEntity,
    policy: BackupPolicyEntity,
  ): Promise<OwnBackup> {
    const artifact = await this.artifactRepo.findLatestDbArtifactForApp(app.id);
    if (!artifact) {
      return { why: 'continuous backup is on but no base backup exists yet' };
    }
    const destination = await this.destinationOf(artifact.locations);
    if (!destination) {
      return {
        why: 'the backup has no destination Flui holds credentials for',
      };
    }
    const engine = this.engines.forEngine(artifact.engine ?? policy.engine);
    const own = { artifact, destination, engine };
    if (isGone(artifact)) {
      return { ...own, why: 'its newest backup is no longer in the bucket' };
    }
    if (engine.loadIntoRestored && !artifact.engineRef) {
      return {
        ...own,
        why: 'the newest dump does not name the object it was written to',
      };
    }
    return own;
  }

  /** By its dump or by its volume, and never by both. */
  private async decideFerretDb(
    app: ApplicationEntity,
    dryRun: boolean,
  ): Promise<RestoredWith[]> {
    const { from, dump, why, notes, volume } = await this.ferretDbSources(app);
    const note = notes.join(', and ');
    if (!dryRun) {
      const choice = choiceAfter(
        app.metadata,
        from,
        from === 'dump' ? dump.artifact.id : undefined,
        note,
      );
      app.metadata = {
        ...app.metadata,
        [FERRETDB_CHOICE]: choice,
      } as unknown as ApplicationEntity['metadata'];
    }
    if (from === 'dump') {
      const database = databaseDumpOutcome(dump.artifact.engineRef);
      const volumes = await this.prepareVolumes(app, true, dryRun, {
        name: volume?.name,
        why: `the database comes back from its dump${note ? `, and ${note}` : ''}`,
      });
      return [
        !volume && note && database.kind === 'database'
          ? { ...database, from: `${database.from}; ${note}` }
          : database,
        ...volumes,
      ];
    }
    const volumes = await this.prepareVolumes(
      app,
      false,
      dryRun,
      undefined,
      from === 'volume' ? volume.name : undefined,
    );
    if (from === 'volume') {
      return volumes.map((v) =>
        note && v.kind === 'volume' && v.what === volume.name
          ? { ...v, from: `${v.from}; ${note}` }
          : v,
      );
    }
    const reason = [why, note].filter(Boolean).join('; ');
    return reason ? [emptyDatabase(reason), ...volumes] : volumes;
  }

  private async ferretDbSources(app: ApplicationEntity): Promise<
    ReturnType<typeof chooseSource> & {
      /** Why its newest dump is of no use, when it is not. */
      why?: string;
      volume?: ReturnType<typeof dataVolumeOf>;
    }
  > {
    const { dumps, unread, why } = await this.readableDumps(app);
    const volume = dataVolumeOf(app);
    const copy = volume && (await this.copyOfVolume(app, volume));
    const unfinished = pendingChoice(app.metadata);
    const source = chooseSource({
      dumps,
      unread,
      unusable: choiceOf(app.metadata)?.unusable,
      pending: [unfinished?.artifactId, unfinished?.kept],
      copy,
      since: unfinished && new Date(unfinished.at),
    });
    return { ...source, why, volume };
  }

  private async whatElse(
    app: ApplicationEntity,
    dumps: FerretDbDump[],
  ): Promise<string> {
    const { dump } = chooseSource({ dumps, since: new Date() });
    const volume = dataVolumeOf(app);
    const copy = volume && (await this.copyOfVolume(app, volume));
    const labels = [
      dump &&
        `${dump.label}${holdsNone(dump) ? ' which holds no documents,' : ''}`,
      copy?.label,
    ].filter(Boolean);
    return labels.length
      ? `. What else can be read: ${labels.join(' ').replace(/,$/, '')}`
      : '';
  }

  /** Newest first. */
  private async readableDumps(app: ApplicationEntity): Promise<{
    dumps: FerretDbDump[];
    unread: UnreadDump[];
    /** Why the newest is of no use, when it is not. */
    why?: string;
  }> {
    const all = (await this.artifactRepo.listDbArtifactsForApp(app.id)).filter(
      (a) => !a.metadata?.plaintextRetiredAt && !isLastBackup(a),
    );
    if (!all.length) {
      const policy = await this.policyRepo.findDbPolicyForApp(app.id);
      return policy
        ? {
            dumps: [],
            unread: [],
            why: 'continuous backup is on but no base backup exists yet',
          }
        : { dumps: [], unread: [] };
    }
    const dumps: FerretDbDump[] = [];
    const unread: UnreadDump[] = [];
    let whyNewest: string;
    for (const artifact of all) {
      const { dump, why, reason } = await this.readableDump(artifact);
      if (artifact === all[0]) whyNewest = why;
      if (dump) dumps.push(dump);
      else {
        unread.push({
          id: artifact.id,
          at: artifact.createdAt,
          label: labelOf(artifact),
          reason,
        });
      }
    }
    return { dumps, unread, why: whyNewest };
  }

  private async readableDump(
    artifact: BackupArtifactEntity,
  ): Promise<{ dump?: FerretDbDump; why?: string; reason?: string }> {
    if (isGone(artifact)) {
      return {
        why: 'its newest dump is no longer in the bucket',
        reason: 'it cannot be read: it is no longer in its storage',
      };
    }
    const names = namesIn(artifact.manifestSummary);
    if (names === 'none') {
      return {
        why: NO_NAMES,
        reason: 'it does not hold the names of its collections',
      };
    }
    const destination = await this.destinationOf(artifact.locations);
    if (!destination) {
      return {
        why: 'the backup has no destination Flui holds credentials for',
        reason: 'it cannot be read: Flui has no credentials for its storage',
      };
    }
    if (!artifact.engineRef) {
      return {
        why: 'the newest dump does not name the object it was written to',
        reason: 'it cannot be read: it does not say where it was written',
      };
    }
    return {
      dump: {
        artifact,
        destination,
        at: artifact.createdAt,
        isSure: names === 'held',
        label: labelOf(artifact),
        documents: contentsOf(artifact.manifestSummary)?.documents,
      },
    };
  }

  private async copyOfVolume(
    app: ApplicationEntity,
    volume: NonNullable<ApplicationEntity['volumes']>[number],
    among?: { before: Date; kept: string[] },
  ): Promise<DatabaseCopy | undefined> {
    const claim = claimNameForVolume(app, volume);
    const artifact = await this.artifactRepo.findLatestVolumeCopyForApp(
      app.id,
      claim,
      among,
    );
    if (!artifact) return undefined;
    const outcome = await this.prepareVolume(
      app,
      volume.name,
      claim,
      false,
      emptyPodRestore(),
      artifact,
    );
    return outcome.kind === 'volume'
      ? {
          artifact,
          at: artifact.createdAt,
          isSure: wasAtRest(artifact.manifestSummary),
          label: `the copy of its volume${takenOn(artifact.createdAt)},`,
        }
      : undefined;
  }

  /**
   * Puts the rebuilt database back under the protection its policy claims.
   *
   * The image neutralises `archive_command` after a restore — the restored
   * config names a file that did not come with it — expecting whoever enables
   * backup to write the real one. A rebuild never enables: it moves the policy
   * row and stops. So the database came back with `archive_mode on` and
   * `archive_command '/bin/true'`, and `pg_stat_archiver` reported success with
   * zero failures while every segment was discarded, under a policy that read
   * enabled and active. Measured 13 hours after a rebuild.
   *
   * Re-arming alone is not enough: the segments already thrown away are
   * recycled, so the old base plus its logs cannot reach any moment after the
   * rebuild. A base taken now is what closes that.
   */
  async rearm(
    applicationId: string,
  ): Promise<{ policyId: string; continuous: boolean } | null> {
    // On existence, not on `enabled`: pausing a database policy is defined as
    // "keep shipping WAL, stop taking bases", so a paused one still ships.
    const policy = await this.policyRepo.findDbPolicyForApp(applicationId);
    if (!policy) return null;

    const destination = await this.destinationOf(policy.destinations);
    if (!destination) {
      throw new Error(
        'the backup policy has no destination Flui holds credentials for, so ' +
          'WAL shipping cannot be re-armed and this database is not protected',
      );
    }

    const engine = this.engines.forEngine(policy.engine);
    await engine.awaitWritable?.(applicationId);

    // A new one, never the old: the rebuilt server restarts its log numbering,
    // so writing into the previous prefix overwrites files the earlier bases
    // point into and makes every one of them unrestorable, silently. Persisted
    // first — the scheduled run reads it from here, and would otherwise re-arm
    // tomorrow with the generation this call replaced.
    const generation = engine.mintGeneration?.();
    if (generation) {
      await this.policyRepo.update(policy.id, {
        metadata: { ...policy.metadata, generation },
      });
    }

    await engine.enable(applicationId, destination, {
      retentionFull: policy.retentionMaxCopies ?? 2,
      generation:
        generation ?? (policy.metadata?.generation as string | undefined),
    });
    const continuous = engine.pointInTime !== false;
    this.logger.log(
      `[rebuild] ${applicationId}: ${continuous ? 'WAL shipping re-armed' : 'scheduled dumps re-armed'}`,
    );
    return { policyId: policy.id, continuous };
  }

  /**
   * Loads the newest dump into the rebuilt database, which boots empty: a dump
   * goes in through the running server, so no environment on the row can do it
   * at first start. Null when the database is restored at boot instead, or
   * when there is nothing to load — `restoreInto` has already said why.
   */
  async loadDump(applicationId: string): Promise<string | null> {
    const app = await this.appRepo.findOne({ where: { id: applicationId } });
    if (isBehindFerretDb(app?.imageRef)) {
      return this.loadFerretDb(app);
    }
    const policy = await this.policyRepo.findDbPolicyForApp(applicationId);
    if (!policy) return null;
    const chosen = choiceOf(app?.metadata);
    if (chosen?.from === 'volume') {
      await this.saveChoice(applicationId, { loaded: true });
      return `database: came back from ${chosen.note}; anything written after the copy was taken is not in it`;
    }
    const artifact = await this.chosenDump(applicationId, chosen);
    if (!artifact) return nothingToLoad(chosen);
    const engine = this.engines.forEngine(artifact.engine ?? policy.engine);
    if (!engine.loadIntoRestored) {
      if (!chosen?.note) return null;
      await this.saveChoice(applicationId, { loaded: true });
      return `database: came back from its continuous backup. ${chosen.note}`;
    }
    if (chosen?.loaded) {
      return `database: the dump ${artifact.engineRef} was already loaded into it`;
    }
    const destination = await this.destinationOf(artifact.locations);
    if (!destination) return nothingToLoad(chosen);
    if (!artifact.engineRef) {
      throw new Error(
        'the newest dump does not name the object it was written to, so the ' +
          'database is running empty',
      );
    }

    await this.refuseOverData(app, chosen?.left, engine, artifact);
    let said: string;
    try {
      said = await this.loadArtifact(
        applicationId,
        engine,
        artifact,
        destination,
      );
    } catch (err) {
      if (chosen) {
        const isSeen = !(
          (err as DumpNotLoaded).cause instanceof LoadNotSeenError
        );
        const left = isSeen && (await engine.holds?.(applicationId));
        await this.saveChoice(applicationId, { left: left || undefined });
      }
      throw err;
    }
    if (chosen) {
      await this.saveChoice(applicationId, { loaded: !chosen.isDoubtful });
    }
    const isOther = chosen?.artifactId && chosen.artifactId !== artifact.id;
    return [
      said,
      isOther &&
        'It is not the one chosen first, which is no longer among the backups',
      chosen?.note,
    ]
      .filter(Boolean)
      .join('. ');
  }

  /** Whatever somebody put there after a load failed is not replaced, however often it is tried. */
  private async refuseOverData(
    app: ApplicationEntity,
    left: Held | undefined,
    engine: ContinuousBackupEngine,
    { engineRef }: BackupArtifactEntity,
  ): Promise<void> {
    if (!left || !engine.holds) return;
    await engine.awaitWritable?.(app.id);
    const now = await engine.holds(app.id);
    if (isDataSince(engine.engine, left, now)) {
      throw new Error(notLoadedOver(now, engineRef, app.slug));
    }
  }

  /** The one `restoreInto` took, also when a newer one was made since: that may be of the empty database. */
  private async chosenDump(
    applicationId: string,
    chosen: FerretDbChoice | undefined,
  ): Promise<BackupArtifactEntity | null> {
    const taken =
      chosen?.artifactId &&
      (await this.artifactRepo.listDbArtifactsForApp(applicationId)).find(
        ({ id }) => id === chosen.artifactId,
      );
    return taken || this.artifactRepo.findLatestDbArtifactForApp(applicationId);
  }

  private async loadArtifact(
    applicationId: string,
    engine: ContinuousBackupEngine,
    artifact: BackupArtifactEntity,
    destination: BackupDestinationEntity,
    /** It goes only into an empty server, so one loaded before a crash is not loaded again. */
    once = false,
  ): Promise<string> {
    await engine.awaitWritable?.(applicationId);
    let loaded: LoadedDump;
    try {
      loaded =
        (once
          ? await engine.loadedAlready?.(applicationId, artifact.engineRef)
          : null) ??
        (await engine.loadIntoRestored(applicationId, {
          sourceAppId: applicationId,
          engineRef: artifact.engineRef,
          engineVersion: artifact.engineVersion,
          destination,
          ...(once ? { leaveSign: true } : {}),
        }));
    } catch (err) {
      throw new DumpNotLoaded(
        `the dump ${artifact.engineRef} could not be loaded, so the database ` +
          `is running without it: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
    this.logger.log(
      `[rebuild] ${applicationId}: loaded the dump ${artifact.engineRef}`,
    );
    if (loaded.tables === 0) {
      return `database: the dump ${artifact.engineRef} holds no tables, so the database came back empty`;
    }
    return [
      `database: loaded the dump ${artifact.engineRef}; anything written after it was taken is not in it`,
      loaded.left,
    ]
      .filter(Boolean)
      .join('. ');
  }

  /** One column by id, read again: a load takes long, and others write to the row meanwhile. */
  private async saveChoice(
    id: string,
    change: Partial<FerretDbChoice>,
  ): Promise<void> {
    const app = await this.appRepo.findOne({
      where: { id },
      select: { id: true, metadata: true } as never,
    });
    const choice = { ...choiceOf(app?.metadata), ...change };
    const metadata = { ...app?.metadata, [FERRETDB_CHOICE]: choice };
    await this.appRepo.update({ id }, { metadata: metadata as never });
  }

  /** What `restoreInto` took, also when a newer backup was made since. */
  private async loadFerretDb(app: ApplicationEntity): Promise<string | null> {
    const chosen = choiceOf(app.metadata);
    if (!chosen) return this.loadNewestFerretDb(app);
    const { said, isLoaded } =
      chosen.from === 'dump'
        ? await this.loadChosen(app, chosen)
        : {
            said: chosen.note
              ? `database: came back from the copy of its volume; ${chosen.note}`
              : null,
            isLoaded: true,
          };
    if (isLoaded) {
      await this.saveChoice(app.id, { loaded: true, kept: undefined });
    }
    return said;
  }

  private async loadNewestFerretDb(
    app: ApplicationEntity,
  ): Promise<string | null> {
    const { from, dump, why } = await this.ferretDbSources(app);
    if (from === 'volume') return null;
    if (dump) return this.loadDumpOf(app, dump);
    if (why !== NO_NAMES) return null;
    throw new Error(
      `${NO_NAMES}, and there is no copy of its volume to fill it from, so the database is running empty. The dump is kept`,
    );
  }

  /** The one that was chosen, or the best that is left when that one is of no use any more. */
  private async loadChosen(
    app: ApplicationEntity,
    chosen: FerretDbChoice,
  ): Promise<Ended> {
    const { artifactId, kept, unusable = [] } = chosen;
    const { dumps, unread } = await this.readableDumps(app);
    const next = chooseSource({
      dumps,
      unread,
      unusable,
      pending: [artifactId, kept],
      since: new Date(chosen.at),
    });
    const isWorthIt = (d: FerretDbDump | undefined) =>
      d && !holdsNone(d) && !unusable.includes(d.artifact.id);
    const first = dumps.find(({ artifact }) => artifact.id === artifactId);
    const dump = first ?? next.dump;
    const others = dumps.filter(
      (d) => d !== dump && !unusable.includes(d.artifact.id),
    );
    if (!first && !isWorthIt(dump)) {
      // Said once as a failure, so that nobody finds it empty without having been told.
      if (!artifactId) return this.loadWhatIsLeft(app, dumps, unusable, next);
      await this.saveChoice(app.id, {
        artifactId: undefined,
        kept: artifactId,
      });
      throw new Error(
        `the backup this database was to come back from can no longer be read, and no other dump ${dump ? 'with documents can be loaded' : 'can be read'}, so the database is running empty: ${next.passed.join('; ')}${await this.whatElse(app, dump ? [dump, ...others] : others)}. Run the rebuild again to go on without it`,
      );
    }
    const id = dump.artifact.id;
    if (!first) {
      await this.saveChoice(app.id, {
        artifactId: id,
        kept: artifactId ?? kept,
      });
    }
    try {
      const said = await this.loadDumpOf(app, dump);
      return {
        said: first
          ? said
          : `${said}. The dump that was chosen first could not be used: ${next.notes.join(', and ')}`,
        isLoaded: true,
      };
    } catch (err) {
      const { cause } = err as DumpNotLoaded;
      if (cause instanceof LoadedBeforeError) return loadedBefore(cause, dumps);
      const isUnusable = cause instanceof UnusableBackupError;
      if (isUnusable) {
        const known = new Set(
          [...unread, ...dumps.map((d) => d.artifact)].map((d) => d.id),
        );
        await this.saveChoice(app.id, {
          artifactId: undefined,
          kept: id,
          unusable: [...unusable, id].filter((u) => known.has(u)),
        });
      }
      const again = others.some(isWorthIt)
        ? '. Run the rebuild again to go on without this dump'
        : '. Run the rebuild again: this dump is tried once more, and then it goes on without it';
      throw new Error(
        `${(err as Error).message.replace(/\.$/, '')}${await this.whatElse(app, others)}${isUnusable ? again : ''}`,
      );
    }
  }

  /**
   * Once it was said that the data does not come back: what could not be loaded,
   * which may load by now, then a dump without documents, which is not the end
   * of the choice, then nothing.
   */
  private async loadWhatIsLeft(
    app: ApplicationEntity,
    dumps: FerretDbDump[],
    unusable: string[],
    { passed }: ReturnType<typeof chooseSource>,
  ): Promise<Ended> {
    const isTried = (d: FerretDbDump) => unusable.includes(d.artifact.id);
    const left = [
      ...dumps.filter((d) => isTried(d) && !holdsNone(d)),
      ...dumps.filter((d) => !isTried(d)).slice(0, 1),
    ];
    const again: string[] = [];
    for (const dump of left) {
      try {
        const said = await this.loadDumpOf(app, dump);
        return {
          said: holdsNone(dump)
            ? `${said}. ${['It holds no documents', ...again, ...passed.filter((p) => !p.startsWith(dump.label))].join('; ')}`
            : said,
          isLoaded: !holdsNone(dump),
        };
      } catch (err) {
        const { cause } = err as DumpNotLoaded;
        if (cause instanceof LoadedBeforeError) {
          return loadedBefore(cause, dumps);
        }
        if (!(cause instanceof UnusableBackupError)) throw err;
        again.push(`${dump.label} could not be loaded this time either`);
      }
    }
    const empty = `database: no dump of it can be ${left.length ? 'loaded' : 'read'}, so the database is running empty`;
    return {
      said: `${[empty, ...again, ...passed].join('; ')}${await this.whatElse(app, [])}`,
      isLoaded: false,
    };
  }

  private loadDumpOf(
    app: ApplicationEntity,
    { artifact, destination }: FerretDbDump,
  ): Promise<string> {
    const engine = this.engines.forEngine(artifact.engine ?? 'postgres-dump');
    return this.loadArtifact(app.id, engine, artifact, destination, true);
  }

  /**
   * Otherwise a live credential for someone else's repository stays in the
   * application's environment for as long as it exists. The running pod is
   * untouched; the next deploy renders clean.
   */
  async forget(applicationId: string): Promise<void> {
    const app = await this.appRepo.findOne({ where: { id: applicationId } });
    if (!app) return;
    if (!this.clearPreviousAttempt(app)) return;
    await this.appRepo.save(app);
    this.logger.log(`[rebuild] ${app.slug}: restore declaration removed`);
  }

  /** True when there was something to remove. */
  private clearPreviousAttempt(app: ApplicationEntity): boolean {
    return clearRestoreDeclaration(
      app,
      this.engines.all().map((e) => e.restoreEnvPrefix),
    );
  }

  /**
   * The continuous engines recover into an empty data directory at first
   * start, driven by environment, so writing it on the row leaves no window in
   * which the application is up and empty. A dump is loaded after the deploy,
   * by `loadDump`.
   */
  private prepareDatabase(
    app: ApplicationEntity,
    { artifact, destination, engine }: OwnBackup,
    dryRun: boolean,
  ): RestoredWith {
    if (engine.loadIntoRestored) {
      return databaseDumpOutcome(artifact.engineRef);
    }
    const versions = {
      engine: engine.engine,
      backup: artifact.engineVersion,
      server: imageServerVersion(app.imageRef),
      loadedAsDump: false,
    };
    const problem = restoreVersionProblem(versions);
    if (problem) {
      if (dryRun) return emptyDatabase(problem);
      throw new Error(problem);
    }
    const unchecked = uncheckedVersionNote(versions);
    if (unchecked && !dryRun) {
      this.logger.warn(`[rebuild] ${app.slug}: ${unchecked}`);
    }
    // Neither instant nor label: both engines read the absence as "newest
    // base, then every log after it". Naming the label pinned recovery to when
    // that backup was taken — measured at 3h51m of WAL discarded, silently.
    const restoreEnv = engine.buildRestoreEnv(
      app.id,
      destination,
      undefined,
      undefined,
      (artifact.manifestSummary?.generation as string | undefined) ?? undefined,
      artifact.manifestSummary,
    );
    const from = `${artifact.engineRef ?? artifact.id} and every log archived after it`;

    if (dryRun) {
      return { kind: 'database', what: 'database', from };
    }

    app.env = withEngineRestoreEnv(
      app.env,
      engine.restoreEnvPrefix,
      restoreEnv,
    );

    return { kind: 'database', what: 'database', from };
  }

  /**
   * One init container per volume with a copy, a stated reason for the rest.
   *
   * The newest copy still stored wins, whichever engine made it: a kopia
   * snapshot is restored by kopia, an rclone archive from before kopia by
   * rclone, each in the pod that will use the volume.
   */
  private async prepareVolumes(
    app: ApplicationEntity,
    databaseHandled: boolean,
    dryRun: boolean,
    /** One that is left empty, and why. */
    left?: { name?: string; why: string },
    /** Whose storage the others have to be in, too. */
    first?: string,
    /** The copy that one is filled from, when it is not the newest. */
    firstFrom?: BackupArtifactEntity,
  ): Promise<RestoredWith[]> {
    const volumes = [...(app.volumes ?? [])].sort(
      (a, b) => Number(b.name === first) - Number(a.name === first),
    );
    if (volumes.length === 0) return [];

    const pod = emptyPodRestore();
    const outcomes: RestoredWith[] = [];
    for (const volume of volumes) {
      if (volume.name === left?.name) {
        outcomes.push({ kind: 'empty', what: volume.name, why: left.why });
        continue;
      }
      outcomes.push(
        await this.prepareVolume(
          app,
          volume.name,
          claimNameForVolume(app, volume),
          databaseHandled && volume.name !== first,
          pod,
          volume.name === first ? firstFrom : undefined,
        ),
      );
    }

    if (dryRun || !pod.credentials || pod.inits.length === 0) return outcomes;
    // The archive variables first: declaring them clears every restore
    // variable, the kopia ones included.
    if (pod.anyArchive) {
      this.declareRclone(app, pod.credentials, pod.anyEncrypted);
    }
    if (pod.kopiaPassword) {
      this.declareKopia(app, pod.credentials, pod.kopiaPassword);
    }
    app.companions = withRestoreInits(
      app.companions,
      pod.inits,
      !!pod.kopiaPassword,
    );
    return outcomes;
  }

  /**
   * One volume. The claim is the name the ledger recorded the copy under: the
   * copy names the live PVC, and this is the rule that produced it on the
   * lost cluster.
   */
  private async prepareVolume(
    app: ApplicationEntity,
    volumeName: string,
    claim: string,
    databaseHandled: boolean,
    pod: PodRestore,
    chosen?: BackupArtifactEntity,
  ): Promise<RestoredWith> {
    const empty = (why: string): RestoredWith => ({
      kind: 'empty',
      what: volumeName,
      why,
    });
    const artifact =
      chosen ??
      (await this.artifactRepo.findLatestVolumeCopyForApp(app.id, claim));
    if (!artifact) return empty(noVolumeCopyReason(databaseHandled));

    const copy = volumeCopyRoute(artifact, databaseHandled);
    if ('refused' in copy) return empty(copy.refused);
    const destination = await this.destinationOf(artifact.locations);
    if (!destination) {
      return empty(
        'a copy exists but Flui holds no credentials for its bucket',
      );
    }
    const { route, prefix } = copy;
    if (route.kind === 's3-archive' && !prefix) {
      return empty('the copy was recorded without the path it was written to');
    }
    pod.credentials ??= destination;
    if (destination.id !== pod.credentials.id) {
      // One set of storage variables serves the whole pod, so a second
      // bucket would be read with the first's credentials.
      return empty(
        'its copy is in a different destination from another volume of the same application',
      );
    }

    if (route.kind === 's3-archive') {
      const encrypted = isCryptSummary(artifact.manifestSummary);
      pod.anyEncrypted ||= encrypted;
      pod.anyArchive = true;
      pod.inits.push(
        rcloneRestoreInitContainer(app, volumeName, prefix!, encrypted),
      );
      return { kind: 'volume', what: volumeName, from: prefix! };
    }
    return this.prepareKopiaVolume(
      app,
      volumeName,
      destination,
      route.record,
      artifact.createdAt,
      pod,
    );
  }

  private prepareKopiaVolume(
    app: ApplicationEntity,
    volumeName: string,
    destination: BackupDestinationEntity,
    record: KopiaSnapshotRecord,
    createdAt: Date,
    pod: PodRestore,
  ): RestoredWith {
    let location: KopiaS3Location;
    try {
      pod.kopiaPassword ??= kopiaRestorePassword(
        this.destinations.decryptPassphrase(destination),
        app.id,
        destination.name,
      );
      location = kopiaLocation(destination, app.id);
    } catch (err) {
      return {
        kind: 'empty',
        what: volumeName,
        why: err instanceof Error ? err.message : String(err),
      };
    }
    pod.inits.push(
      kopiaRestoreInitContainer(volumeName, location, app.id, record),
    );
    return {
      kind: 'volume',
      what: volumeName,
      from: `the kopia snapshot ${record.snapshotId}${takenOn(createdAt)}`,
    };
  }

  private declareKopia(
    app: ApplicationEntity,
    destination: BackupDestinationEntity,
    password: string,
  ): void {
    app.env = withKopiaRestoreEnv(
      app.env,
      password,
      this.encryption.decrypt(destination.accessKeyEncrypted),
      this.encryption.decrypt(destination.secretKeyEncrypted),
    );
  }

  /** From the environment, so the secret half lands in the application's
   * Secret rather than in the pod spec. */
  private declareRclone(
    app: ApplicationEntity,
    destination: BackupDestinationEntity,
    encrypted: boolean,
  ): void {
    const accessKey = this.encryption.decrypt(destination.accessKeyEncrypted);
    const secretKey = this.encryption.decrypt(destination.secretKeyEncrypted);
    app.env = withRcloneRestoreEnv(
      app.env,
      destination,
      accessKey,
      secretKey,
      encrypted
        ? cryptEnv(
            restorePasswords(
              this.destinations.decryptPassphrase(destination),
              destination.name,
            ),
            RESTORE_CRYPT_PREFIX,
          )
        : null,
    );
  }

  private async destinationOf(
    locations: Array<{ role: string; destinationId?: string }> | undefined,
  ): Promise<BackupDestinationEntity | null> {
    const id = locations?.find(
      (l) => l.role === DestinationRole.PRIMARY,
    )?.destinationId;
    return id ? await this.destRepo.findById(id) : null;
  }
}
