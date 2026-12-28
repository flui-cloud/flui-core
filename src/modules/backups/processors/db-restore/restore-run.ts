import { CatalogInstallStatus } from '../../../catalog/enums/catalog-install-status.enum';
import { RestoreJobStatus } from '../../enums/restore-job.enum';

export interface RunRestoreJobData {
  restoreJobId: string;
  operationId: string;
  /** How often the queue gave up on it because its worker had died. */
  timesDropped?: number;
}

/** One turn at a restore: a worker the queue believes dead may still be at it. */
export interface Turn {
  restoreJobId: string;
  operationId: string;
  turn: string;
}

export class OvertakenError extends Error {}

/** The data is back and only Flui could not write it down: never a reason to remove it. */
export class NotWrittenError extends Error {}

/** Seen here: what was made does not have the data. */
export class NoDataError extends Error {}

export const DELETED =
  'The new database was deleted while it was being restored, so the restore was stopped.';

/** Past this, nothing of a restore is left to do. */
export const OVER = [RestoreJobStatus.COMPLETED, RestoreJobStatus.FAILED];

export const LEAVING = [
  CatalogInstallStatus.UNINSTALLING,
  CatalogInstallStatus.UNINSTALLED,
];

export const LONGEST_PAUSE_MS = 60_000;

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const sentence = (text: string): string =>
  text.replace(/(?<![.\s])[.\s]*$/, '.');

/** They bear the same name, as both were made for it. */
export const firstStillThere = (name: string): string =>
  `Flui first made another database named "${name}" for this restore and could not remove it. ` +
  'Of the two, delete the older one: it may hold the keys of the backup storage.';

export const mayHoldKeys = (name: string): string =>
  `The new database "${name}" is still there: it may have the data, and its configuration may still hold the keys of the backup storage. ` +
  'Check its data, then keep it or delete it from Flui. If the data is not all there, start the restore again.';
