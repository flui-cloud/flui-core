import { NotFoundException } from '@nestjs/common';
import { ObjectStorageKeyService } from './object-storage-key.service';

/** The providers that take a key made for storage alone. */
export class StorageKeyConnections {
  private readonly services: ReadonlyMap<string, ObjectStorageKeyService>;

  constructor(services: ObjectStorageKeyService[]) {
    this.services = new Map(services.map((one) => [one.about.slug, one]));
  }

  of(provider: string): ObjectStorageKeyService {
    const found = this.services.get(provider.toLowerCase());
    if (!found) {
      throw new NotFoundException(
        `Flui takes a separate key for storage only for: ${[...this.services.keys()].join(', ')}.`,
      );
    }
    return found;
  }
}
