import { BackupDestinationEntity } from '../entities/backup-destination.entity';

const KEYS = [
  'accessKeyEncrypted',
  'secretKeyEncrypted',
  'encryptionPassphraseEncrypted',
] as const;

export type BackupDestinationView = Omit<
  BackupDestinationEntity,
  (typeof KEYS)[number]
>;

/** What an API answer says about a destination: its keys stay in Flui. */
export function withoutKeys(
  destination: BackupDestinationEntity,
): BackupDestinationView {
  const view: Partial<BackupDestinationEntity> = { ...destination };
  for (const key of KEYS) delete view[key];
  return view as BackupDestinationView;
}
