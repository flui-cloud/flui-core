import { StorageBackendFactory } from '../../storage/factories/storage-backend.factory';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupDestinationsService } from '../services/backup-destinations.service';

/** All that is in a folder of a destination, page by page. Throws when it cannot be read whole. */
export async function* storedObjects(
  storage: StorageBackendFactory,
  destinations: BackupDestinationsService,
  destination: BackupDestinationEntity,
  folder: string,
): AsyncGenerator<{ key: string; at: Date }> {
  const backend = storage.forProvider(destination.provider as any);
  const creds = destinations.toCredentials(destination);
  let token: string | undefined;
  do {
    const page = await backend.listObjects(creds, folder, token);
    yield* page.objects;
    token = page.continuationToken;
    if (page.hasMore && !token) throw new Error('the list was cut short');
    if (!page.hasMore) token = undefined;
  } while (token);
}
