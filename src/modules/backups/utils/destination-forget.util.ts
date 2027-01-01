import { EncryptionMode } from '../enums/destination-health.enum';

export type DestinationUseKind =
  | 'schedule'
  | 'cluster-protection'
  | 'workspace'
  | 'backup-running'
  | 'restore-running'
  | 'application-moving';

/** Something that still writes to a destination, or reads from it now. */
export interface DestinationUse {
  kind: DestinationUseKind;
  id: string;
  name: string;
  cluster: string | null;
}

export interface EncryptedBackups {
  /** Flui made the password. */
  fluiKey: number;
  /** The person chose the passphrase. */
  ownPassphrase: number;
  /** Backups of Flui itself, sealed to the key file the person keeps. */
  keyFile: number;
}

export interface DestinationForgetPlan {
  destinationId: string;
  name: string;
  bucket: string;
  pathPrefix: string | null;
  /** Why Flui will not forget it now; null when it can. */
  refusal: string | null;
  usedBy: DestinationUse[];
  /** Backups whose only copy is here: none can be restored until it is connected again. */
  backups: number;
  platformBackups: number;
  workspaceBackups: number;
  encrypted: EncryptedBackups;
  /** Schedules that run no more and have no other place, removed with it. */
  schedulesRemoved: string[];
  /**
   * Whether Flui's own backup works. What is kept aside is in Flui's database:
   * without that backup, losing the server loses the password too.
   */
  ownBackupOn: boolean;
}

export interface DestinationForgetResult {
  destinationId: string;
  name: string;
  bucket: string;
  pathPrefix: string | null;
  backupsForgotten: number;
  schedulesRemoved: number;
  /** The password and the list of the backups are kept aside. */
  kept: boolean;
}

const NAMED = 5;

const on = (use: DestinationUse) =>
  use.cluster ? ` (cluster ${use.cluster})` : '';

export function describeUse(use: DestinationUse): string {
  switch (use.kind) {
    case 'schedule':
      return `the backup schedule ${use.name}${on(use)}`;
    case 'cluster-protection':
      return `the automatic protection of cluster ${use.name}`;
    case 'workspace':
      return `the daily backup of Workspace ${use.name}`;
    case 'backup-running':
      return `a backup running now: ${use.name}${on(use)}`;
    case 'restore-running':
      return `a restore running now${on(use)}`;
    case 'application-moving':
      return `the move of ${use.name} to another cluster`;
  }
}

export function inUseRefusal(
  name: string,
  uses: DestinationUse[],
): string | null {
  if (uses.length === 0) return null;
  const named = uses.slice(0, NAMED).map(describeUse);
  const rest = uses.length - named.length;
  const list =
    rest > 0 ? `${named.join('; ')}; and ${rest} more` : named.join('; ');
  return `${name} is still in use by ${list}. Delete that or give it another destination, or wait for what is running, then try again.`;
}

export function madeByFluiRefusal(dest: { id: string; name: string }): string {
  return (
    `Flui created the storage of ${dest.name}, so it is deleted together with its backups instead: ` +
    `flui backup destination delete ${dest.id} --delete-data`
  );
}

export function encryptedCounts(
  modes: Array<{ mode: EncryptionMode | string; count: number }>,
): EncryptedBackups {
  const of = (mode: EncryptionMode) =>
    modes
      .filter((m) => m.mode === mode)
      .reduce((sum, m) => sum + Number(m.count), 0);
  return {
    fluiKey: of(EncryptionMode.FLUI_MANAGED),
    ownPassphrase: of(EncryptionMode.BYO_PASSPHRASE),
    keyFile: of(EncryptionMode.OPERATOR),
  };
}
