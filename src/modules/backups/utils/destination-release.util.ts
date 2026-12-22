import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { trimSlashes } from './destination-layout.util';

const FLUI_BUCKET_NAME = /^flui-backups-[a-z0-9]{12}$/;

export type BucketKeptReason =
  | 'not_created_by_flui'
  | 'holds_other_data'
  | 'used_by_another_destination'
  | 'unreadable'
  | 'delete_failed';

export interface DestinationReleasePlan {
  destinationId: string;
  name: string;
  provider: StorageBackendProvider;
  bucket: string;
  pathPrefix: string | null;
  provisionedByFlui: boolean;
  /** Why Flui will not delete this destination's data; null when it can. */
  refusal: string | null;
  backups: number;
  platformBackups: number;
  policies: number;
  objects: number | null;
  bytes: number | null;
  bucketCreatedByFlui: boolean;
  bucketGoes: boolean;
  bucketKeptBecause: BucketKeptReason | null;
  error: string | null;
}

export interface DestinationReleaseResult {
  destinationId: string;
  name: string;
  bucket: string;
  pathPrefix: string | null;
  objectsDeleted: number;
  bucketDeleted: boolean;
  bucketKeptBecause: BucketKeptReason | null;
  /** The bucket was already gone: there was nothing left to delete in it. */
  bucketAlreadyGone?: boolean;
  policiesRemoved: number;
  protectionsStopped: number;
  backupsForgotten: number;
  destinationRemoved: boolean;
  error: string | null;
}

type DestinationFacts = Pick<
  BackupDestinationEntity,
  'name' | 'bucket' | 'pathPrefix' | 'metadata'
>;

export function provisionedByFlui(dest: Pick<DestinationFacts, 'metadata'>) {
  return dest.metadata?.autoProvisioned === true;
}

/**
 * Destinations saved before the flag existed are Flui's when they were
 * provisioned and the bucket carries the name the provisioners give it.
 */
export function bucketCreatedByFlui(dest: DestinationFacts): boolean {
  const flag = dest.metadata?.bucketCreatedByFlui;
  if (typeof flag === 'boolean') return flag;
  return provisionedByFlui(dest) && FLUI_BUCKET_NAME.test(dest.bucket);
}

export function releaseRefusal(dest: DestinationFacts): string | null {
  if (!provisionedByFlui(dest)) {
    return (
      `Flui did not provision the destination ${dest.name}: the bucket ${dest.bucket} and what is in it are yours. ` +
      'Delete the destination without its data; the bucket is left as it is.'
    );
  }
  if (!trimSlashes(dest.pathPrefix)) {
    return (
      `The destination ${dest.name} has no folder of its own in the bucket ${dest.bucket}, ` +
      'so its backups cannot be told apart from anything else stored there.'
    );
  }
  return null;
}

export function isUnderPrefix(key: string, root: string): boolean {
  return key === root || key.startsWith(`${root}/`);
}

export function bucketKeptBecause(facts: {
  createdByFlui: boolean;
  sharedWithAnotherDestination: boolean;
  holdsOtherData: boolean | null;
}): BucketKeptReason | null {
  if (!facts.createdByFlui) return 'not_created_by_flui';
  if (facts.sharedWithAnotherDestination) return 'used_by_another_destination';
  if (facts.holdsOtherData === null) return 'unreadable';
  if (facts.holdsOtherData) return 'holds_other_data';
  return null;
}

/** The storage answered that the bucket does not exist. */
export function isMissingBucket(err: unknown): boolean {
  const e = err as {
    name?: string;
    Code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (e?.name === 'NoSuchBucket' || e?.Code === 'NoSuchBucket') return true;
  return (
    e?.$metadata?.httpStatusCode === 404 &&
    /bucket does not exist/i.test(e?.message ?? '')
  );
}
