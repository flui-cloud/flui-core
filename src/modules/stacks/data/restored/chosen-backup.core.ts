import { repositoryOf } from '../../../../common/utils/image-repository';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { BackupArtifactEntity } from '../../../backups/entities/backup-artifact.entity';
import { ArtifactLocationState } from '../../../backups/enums/artifact-location-state.enum';
import { BackupEngineClass } from '../../../backups/enums/backup-engine-class.enum';
import type { CopyJob } from '../real/copy-scripts.core';
import type { RealDataRequest } from '../real/real-data.core';

export const STORAGE_GONE = 'The storage of this backup was removed.';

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

export const placeOf = ({
  run,
  source,
}: Pick<BringBackup, 'run' | 'source'>): string =>
  run.place ?? source.k8sNamespace;

export const isAvailable = ({ state }: { state: string }): boolean =>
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

export const installedImage = ({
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

export const ownerOf = (artifact: BackupArtifactEntity): unknown =>
  artifact.engineClass === BackupEngineClass.DATABASE
    ? artifact.manifestSummary?.applicationId
    : undefined;
