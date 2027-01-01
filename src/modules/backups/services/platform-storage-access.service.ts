import { Injectable, NotFoundException } from '@nestjs/common';
import {
  SealedStorageAccess,
  StoragePlace,
  storageFingerprint,
} from '../utils/storage-access.util';
import { BackupDestinationsService } from './backup-destinations.service';
import { PlatformKeyBundleService } from './platform-key-bundle.service';
import { PlatformReadinessService } from './platform-readiness.service';

/**
 * Once the installation is gone its database is too, and with it the only copy
 * of a storage key that Flui was given or made. This is that copy, for the
 * person who will rebuild it.
 */
@Injectable()
export class PlatformStorageAccessService {
  constructor(
    private readonly readiness: PlatformReadinessService,
    private readonly destinations: BackupDestinationsService,
    private readonly bundle: PlatformKeyBundleService,
  ) {}

  async sealed(): Promise<SealedStorageAccess> {
    const policy = await this.readiness.platformPolicy();
    const recipient = policy?.metadata?.platform?.recipient;
    const places = (policy?.destinations ?? [])
      .filter((d) => d.enabled && d.destination)
      .map(({ destination }): StoragePlace => {
        const creds = this.destinations.toCredentials(destination);
        return {
          endpoint: creds.endpoint,
          region: creds.region,
          bucket: creds.bucket,
          prefix: creds.pathPrefix ?? null,
          forcePathStyle: creds.forcePathStyle ?? true,
          accessKey: creds.accessKey,
          secretKey: creds.secretKey,
        };
      });
    if (!recipient || !places.length) {
      throw new NotFoundException(
        "Flui's own backup is not set up yet: run `flui backup platform setup`.",
      );
    }
    const sealed = await this.bundle.sealTo(
      recipient,
      Buffer.from(JSON.stringify({ version: 1, places }), 'utf-8'),
    );
    return {
      recipient,
      fingerprint: storageFingerprint(places),
      sealed: sealed.toString('base64'),
    };
  }
}
