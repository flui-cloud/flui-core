import { BadRequestException } from '@nestjs/common';
import { errorText } from '../../shared/utils/error.util';
import { GenericS3Backend } from '../../storage/implementations/generic-s3.backend';
import { storageRefusal } from '../../storage/utils/storage-refusal.util';
import type { ObjectStorageKeyProfile } from './object-storage-key.service';
import { PROBE_BUCKET, StoragePlace } from './storage-key-form';
import { KeyPair } from './storage-key-pair';

const NOT_ACCEPTED_YET = new Set(['InvalidAccessKeyId', 'AccessDenied']);
const TRY_AGAIN_MS = 2000;

const asError = (err: unknown): Error =>
  err instanceof Error ? err : new Error(errorText(err));

/** Everything Flui does on storage, done once with a key: create, write, read, delete, remove. */
export class StorageKeyTrial {
  constructor(
    private readonly s3: GenericS3Backend,
    private readonly storage: ObjectStorageKeyProfile,
  ) {}

  async run(key: KeyPair, place: StoragePlace): Promise<void> {
    const { name, permissionHint, storage, forcePathStyle } = this.storage;
    const creds = {
      provider: storage,
      ...place,
      bucket: `${PROBE_BUCKET}${Date.now().toString(36)}`,
      forcePathStyle,
      ...key,
    };
    const refused = await this.onceSettled(
      () => this.s3.ensureBucket(creds).then(() => null, asError),
      (err) => !err || !NOT_ACCEPTED_YET.has(err.name),
    );
    if (refused) {
      throw new BadRequestException(
        [
          `This key cannot create a bucket at ${name}: ${storageRefusal(refused, creds.bucket)}.`,
          ...this.mustBeTurnedOn(place.region),
          permissionHint,
        ].join(' '),
      );
    }
    const used = await this.onceSettled(
      () => this.s3.testReadWrite(creds),
      ({ healthy }) => healthy,
    );
    const left = await this.onceSettled(
      () => this.removeTestBucket(creds),
      (why) => !why,
    );
    const problems = [
      ...(used.healthy
        ? []
        : [
            `This key cannot write, read back and delete a file at ${name}: ${used.error}.`,
          ]),
      ...(left
        ? [
            `The test bucket ${creds.bucket} could not be deleted (${left}): delete it at ${name}.`,
          ]
        : []),
    ];
    if (problems.length > 0) {
      throw new BadRequestException([...problems, permissionHint].join(' '));
    }
  }

  private mustBeTurnedOn(region: string): string[] {
    const place = this.storage.regions.find(({ id }) => id === region);
    return place?.optIn
      ? [
          `${place.name} (${region}) also has to be turned on in your account first.`,
        ]
      : [];
  }

  /**
   * A provider can refuse for a few seconds a key it has just made, and accept
   * it for one thing before another.
   */
  private async onceSettled<T>(
    use: () => Promise<T>,
    settled: (out: T) => boolean,
  ): Promise<T> {
    const until = Date.now() + (this.storage.settlesInMs ?? 0);
    for (;;) {
      const out = await use();
      if (settled(out) || Date.now() >= until) return out;
      await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_MS));
    }
  }

  /** Why the bucket is still there, or null once it is gone. */
  private async removeTestBucket(
    creds: Parameters<GenericS3Backend['deleteBucketIfEmpty']>[0],
  ): Promise<string | null> {
    try {
      const gone = await this.s3.deleteBucketIfEmpty(creds);
      return gone ? null : 'it is not empty';
    } catch (err) {
      return errorText(err);
    }
  }
}
