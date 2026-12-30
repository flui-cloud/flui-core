import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { BackupArtifactEntity } from '../../../backups/entities/backup-artifact.entity';
import type { BackupDestinationEntity } from '../../../backups/entities/backup-destination.entity';
import type { BackupOrigin } from '../../../backups/services/backup-origin.service';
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
  imageServerVersion,
  serverMajor,
} from '../../../backups/utils/engine-version.util';
import { isBehindFerretDb } from '../../../backups/utils/restore-entry.util';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { resolveRestoreIdentities } from '../../../backups/utils/db-restore-identities.util';
import { isCopySpace } from '../../core/instance-space.manifest';
import { CannotGoOnError } from '../../executor/executor-errors';
import type { CopyJob } from '../real/copy-scripts.core';
import { volumeBytesOf } from '../real/real-data.core';
import { mariadbShipperImage } from '../../../backups/utils/mariadb-shipper-image';
import { engineOf, familyOf } from '../step-scripts.core';
import {
  type BringBackup,
  type ChosenBackup,
  STORAGE_GONE,
  imageFrom,
  installedImage,
  ownerOf,
  placeOf,
} from './chosen-backup.core';
import { RestoredJob } from './restored-job.core';
import {
  DumpFacts,
  baseEnv,
  baseFiles,
  dumpEnv,
  dumpFetches,
  dumpFiles,
  layDown,
} from './restored-scripts.core';

const GIB = 1024 ** 3;

/** Set aside for a backup whose size nobody knows: as much as any container may take. */
const MOST_UNMEASURED = 8 * GIB;

/** Where a highly available PostgreSQL keeps its data, which has no volume of the application. */
const POSTGRES_VOLUME = '/var/lib/postgresql/data';

/** The job that opens one backup, with the tools its engine needs. */
@Injectable()
export class RestoredJobsService {
  constructor(
    private readonly k8s: KubernetesService,
    private readonly artifacts: BackupArtifactRepository,
    private readonly destinations: BackupDestinationRepository,
    private readonly engines: ContinuousBackupEngineRegistry,
  ) {}

  async jobFor(ask: BringBackup): Promise<RestoredJob> {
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
      ...this.opened(
        family,
        common.image,
        artifact.engineVersion ?? imageServerVersion(installed),
      ),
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
  private opened(family: DumpFamily, image: string, version?: string) {
    return family.name === 'postgres'
      ? { before: { image, command: layDown('flui-entrypoint.sh true') } }
      : {
          before: {
            image: mariadbShipperImage(image, version),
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

  engineFor(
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
    return this.engines.forEngine(artifact.engine);
  }
}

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
