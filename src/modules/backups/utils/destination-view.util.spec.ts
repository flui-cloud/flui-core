import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { withoutKeys } from './destination-view.util';

describe('withoutKeys', () => {
  const destination = {
    id: 'd-1',
    name: 'offsite',
    bucket: 'copies',
    accessKeyEncrypted: 'sealed-access',
    secretKeyEncrypted: 'sealed-secret',
    encryptionPassphraseEncrypted: 'sealed-passphrase',
  } as BackupDestinationEntity;

  it('keeps what a page shows and leaves out every key', () => {
    expect(withoutKeys(destination)).toEqual({
      id: 'd-1',
      name: 'offsite',
      bucket: 'copies',
    });
  });

  it('does not change the stored destination', () => {
    withoutKeys(destination);
    expect(destination.secretKeyEncrypted).toBe('sealed-secret');
  });
});
