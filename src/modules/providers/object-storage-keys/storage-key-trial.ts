import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { errorText } from '../../shared/utils/error.util';
import {
  GenericS3Backend,
  PROBE_FILE,
} from '../../storage/implementations/generic-s3.backend';
import { storageRefusal } from '../../storage/utils/storage-refusal.util';
import type { ObjectStorageKeyProfile } from './object-storage-key.service';
import { PROBE_BUCKET, StoragePlace } from './storage-key-form';
import { KeyPair } from './storage-key-pair';

export const NOT_ACCEPTED_YET_CODE = 'STORAGE_KEY_NOT_ACCEPTED_YET';

const NOT_ACCEPTED_YET = ['InvalidAccessKeyId', 'AccessDenied'];
const TRY_AGAIN_MS = 2000;
/** One request waits this long. A slower provider is asked again by the caller. */
const ONE_WAIT_MS = 20_000;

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
      bucket: `${PROBE_BUCKET}${this.trialName(key)}`,
      forcePathStyle,
      ...key,
    };
    const refused = await this.onceSettled(
      () => this.s3.ensureBucket(creds).then(() => null, this.leftByEarlierTry),
      (err) => !err || !this.mayBeTooNew(err),
    );
    if (refused) {
      const problem = [
        `This key cannot create a bucket at ${name}: ${storageRefusal(refused, creds.bucket)}.`,
        ...this.mustBeTurnedOn(place.region),
        permissionHint,
      ].join(' ');
      throw this.refusal(problem, this.mayBeTooNew(refused));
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
      throw this.refusal([...problems, permissionHint].join(' '), true);
    }
  }

  /** The same one each time where a key is sent again, so that a later try also removes it. */
  private trialName({ accessKey }: KeyPair): string {
    return this.settlesSlowly
      ? createHash('sha256').update(accessKey).digest('hex').slice(0, 12)
      : Date.now().toString(36);
  }

  /** The name of the test bucket is its own there, so one that exists is from an earlier try. */
  private readonly leftByEarlierTry = (err: unknown): Error | null => {
    const failure = asError(err);
    return this.settlesSlowly && failure.name === 'BucketAlreadyExists'
      ? null
      : failure;
  };

  private refusal(problem: string, mayBeTooNew: boolean): BadRequestException {
    if (!this.settlesSlowly || !mayBeTooNew) {
      return new BadRequestException(problem);
    }
    const minutes = Math.ceil((this.storage.settlesInMs ?? 0) / 60_000);
    return new BadRequestException({
      message: `${problem} A new key can take up to ${minutes} minutes to work at ${this.storage.name}: send it again later. If it is not new, check that it is right and what it may do.`,
      code: NOT_ACCEPTED_YET_CODE,
    });
  }

  private get settlesSlowly(): boolean {
    return (this.storage.settlesInMs ?? 0) > ONE_WAIT_MS;
  }

  /** A slow provider does not know the secret yet, and calls it wrong. */
  private mayBeTooNew({ name }: Error): boolean {
    return (
      NOT_ACCEPTED_YET.includes(name) ||
      (this.settlesSlowly && name === 'SignatureDoesNotMatch')
    );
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
    const until =
      Date.now() + Math.min(this.storage.settlesInMs ?? 0, ONE_WAIT_MS);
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
      if (await this.s3.deleteBucketIfEmpty(creds)) return null;
      const { keys } = await this.s3.listObjects(creds, PROBE_FILE);
      await this.s3.deleteObjects(creds, keys);
      return (await this.s3.deleteBucketIfEmpty(creds))
        ? null
        : 'it is not empty';
    } catch (err) {
      return errorText(err);
    }
  }
}
