jest.mock('@kubernetes/client-node', () => ({}));

import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ApiTokenRepository } from '../../access/repositories/api-token.repository';
import { KeyStorageService } from '../../access/services/key-storage.service';
import { moduleStorageCost } from '../../backups/utils/storage-list-price.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { ObjectStorageProvisionerFactory } from '../../storage/factories/object-storage-provisioner.factory';
import { GenericS3Backend } from '../../storage/implementations/generic-s3.backend';
import { ObjectStoragePresetsService } from '../../storage/services/object-storage-presets.service';
import { StorageModule } from '../../storage/storage.module';
import { addStorageKind } from '../../storage/utils/storage-kinds';
import { HetznerObjectStorageConnectionService } from '../implementations/hetzner/object-storage/hetzner-object-storage-connection.service';
import { HetznerObjectStoragePreset } from '../implementations/hetzner/object-storage/hetzner-object-storage.preset';
import { HetznerObjectStorageProvisioner } from '../implementations/hetzner/object-storage/hetzner-object-storage.provisioner';
import { OvhObjectStoragePreset } from '../implementations/ovh/object-storage/ovh-object-storage.preset';
import { OvhObjectStorageProvisioner } from '../implementations/ovh/object-storage/ovh-object-storage.provisioner';
import { ScalewayObjectStorageConnectionService } from '../implementations/scaleway/object-storage/scaleway-object-storage-connection.service';
import { ScalewayObjectStoragePreset } from '../implementations/scaleway/object-storage/scaleway-object-storage.preset';
import { ScalewayObjectStorageProvisioner } from '../implementations/scaleway/object-storage/scaleway-object-storage.provisioner';
import {
  ADDED_PROVIDERS,
  AddedProviders,
} from '../module-host/added-providers';
import { Descriptor } from '../module-host/contract.generated';
import { factsOf, moduleStorageOf } from '../module-host/module-storage';
import { StorageKeyConnections } from './storage-key-connections';
import { STORAGE_KEY_ENTITIES, STORAGE_PROVIDERS } from './storage-providers';

const DESCRIPTOR = {
  id: 'acme',
  name: 'Acme Cloud',
  objectStorage: {
    name: 'Acme Boxes',
    provisioning: 'key_required',
    forcePathStyle: false,
    defaultLocation: 'east',
    price: { currency: 'USD', source: 'Acme price list', readOn: '2027-01-01' },
    connection: {
      kind: 'access_key',
      fields: ['accessKey', 'secretKey', 'space'].map((key) => ({
        key,
        label: key,
        hint: '',
        secret: key === 'secretKey',
        required: true,
      })),
    },
    locations: [
      {
        id: 'east',
        name: 'East',
        endpoint: 'https://{space}.east.acme.example',
        perGbMonth: '0.0250',
      },
      {
        id: 'west',
        name: 'West',
        endpoint: 'https://{space}.west.acme.example',
      },
    ],
  },
} as unknown as Descriptor;

const KEY = { accessKey: 'KEY', secretKey: 'KEY-secret' };
const same = (v: string) => v;

interface Setup {
  refusals?: string[];
  exists?: boolean;
  /** How many times the key cannot write, then cannot delete, before it can. */
  unwritable?: number;
  undeletable?: number;
  /** Already in the test bucket. */
  files?: string[];
}

async function wired(setup: Setup = {}) {
  const storage = moduleStorageOf(DESCRIPTOR)!;
  addStorageKind('acme', factsOf(storage));
  const refusals = [...(setup.refusals ?? [])];
  let { unwritable = 0, undeletable = 0 } = setup;
  let files = setup.files ?? [];
  const made: Record<string, unknown>[] = [];
  const s3 = {
    ensureBucket: async (creds: Record<string, unknown>) => {
      const name = refusals.shift();
      if (name) throw Object.assign(new Error(name), { name });
      made.push(creds);
      return !setup.exists;
    },
    testReadWrite: async () =>
      unwritable-- > 0
        ? { healthy: false, error: 'not yet' }
        : { healthy: true },
    deleteBucketIfEmpty: async () => {
      if (undeletable-- > 0) throw new Error('not yet');
      return files.length === 0;
    },
    listObjects: async (_creds: unknown, prefix: string) => ({
      keys: files.filter((file) => file.startsWith(prefix)),
    }),
    deleteObjects: async (_creds: unknown, keys: string[]) => {
      files = files.filter((file) => !keys.includes(file));
    },
  };
  let saved: Record<string, unknown>[] = [];
  const tokens = {
    findByProviderAndPurpose: async () => saved,
    createToken: async (
      _provider: string,
      label: string,
      _description: string,
      secret: string,
      more: { encryptedAccessKey: string; credentialType: string },
    ) => {
      saved = [
        {
          ...more,
          id: 't',
          label,
          encrypted_token: secret,
          encrypted_access_key: more.encryptedAccessKey,
          credential_type: more.credentialType,
        },
      ];
      return saved[0];
    },
    deleteToken: async () => undefined,
  };
  const cipher = {
    encrypt: same,
    decrypt: same,
    encryptKeyToString: same,
    decryptKeyFromString: same,
  };
  const app = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ ignoreEnvFile: true }), StorageModule],
    providers: [
      ...STORAGE_PROVIDERS,
      OvhObjectStoragePreset,
      ScalewayObjectStoragePreset,
      HetznerObjectStoragePreset,
      HetznerObjectStorageConnectionService,
      ScalewayObjectStorageConnectionService,
      HetznerObjectStorageProvisioner,
      ScalewayObjectStorageProvisioner,
      { provide: OvhObjectStorageProvisioner, useValue: {} },
      { provide: ApiTokenRepository, useValue: tokens },
      { provide: EncryptionService, useValue: cipher },
      {
        provide: ADDED_PROVIDERS,
        useValue: Object.assign(new AddedProviders(), { storages: [storage] }),
      },
      ...STORAGE_KEY_ENTITIES.map((entity) => ({
        provide: getRepositoryToken(entity),
        useValue: { find: async () => [] },
      })),
    ],
  })
    .overrideProvider(KeyStorageService)
    .useValue(cipher)
    .overrideProvider(GenericS3Backend)
    .useValue(s3)
    .compile();
  return {
    made,
    keys: app.get(StorageKeyConnections).of('acme'),
    connections: app.get(StorageKeyConnections),
    presets: app.get(ObjectStoragePresetsService),
    provisioner: app
      .get(ObjectStorageProvisionerFactory)
      .forProvider('acme_object_storage' as StorageBackendProvider)!,
  };
}

const CONNECT = { ...KEY, region: 'west', settings: { space: 'mine' } };

describe('the storage a module brings', () => {
  it('is offered beside the ones Flui has code for', async () => {
    const { presets, connections } = await wired();
    expect(presets.list().map(({ provider }) => provider)).toEqual([
      StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
      StorageBackendProvider.OVH_OBJECT_STORAGE,
      StorageBackendProvider.HETZNER_OBJECT_STORAGE,
      'acme_object_storage',
      StorageBackendProvider.MINIO,
      StorageBackendProvider.GENERIC_S3,
    ]);
    expect(
      presets.forProvider('acme_object_storage' as StorageBackendProvider),
    ).toMatchObject({
      label: 'Acme Boxes',
      defaultRegion: 'east',
      forcePathStyle: false,
      description: expect.stringContaining('0.025 USD per GB a month'),
    });
    expect(connections.of('hetzner').about.name).toBe('Hetzner');
    expect(() => connections.of('nobody')).toThrow(
      'only for: hetzner, scaleway, acme',
    );
  });

  it('asks what the module says, and where, with the price', async () => {
    const form = (await wired()).keys.form();
    expect(form).toMatchObject({
      provider: 'acme',
      name: 'Acme Boxes',
      defaultRegion: 'east',
      regions: [
        { id: 'east', name: 'East', price: '0.025 USD per GB a month' },
        { id: 'west', name: 'West' },
      ],
    });
    expect(form.fields.map(({ key }) => key)).toEqual([
      'accessKey',
      'secretKey',
      'space',
    ]);
  });

  it('makes buckets with the key connected, where it was tried out', async () => {
    const h = await wired();
    expect(await h.provisioner.isReady('u')).toMatchObject({
      ready: false,
      reason: 'CONNECT_STORAGE_KEY_REQUIRED',
      message: expect.stringContaining('flui provider connect acme'),
    });
    await expect(
      h.provisioner.provisionDestination({ userId: 'u', clusterId: 'c' }),
    ).rejects.toThrow('connect a key for its storage');

    expect(await h.keys.connect(CONNECT)).toMatchObject({
      connected: true,
      region: 'west',
    });
    expect(h.made[0].bucket).toMatch(/^flui-backups-probe-/);
    expect(await h.provisioner.isReady('u')).toEqual({
      ready: true,
      region: 'west',
    });
    expect(
      await h.provisioner.provisionDestination({ userId: 'u', clusterId: 'c' }),
    ).toEqual({
      ...KEY,
      bucket: 'flui-backups-u-west',
      region: 'west',
      endpoint: 'https://mine.west.acme.example',
      forcePathStyle: false,
      pathPrefix: 'flui/c',
      usableForEtcdL1: false,
      alreadyExisted: false,
    });
  });

  it('says when the bucket was there before', async () => {
    const h = await wired({ exists: true });
    await h.keys.connect(CONNECT);
    expect(
      await h.provisioner.provisionDestination({ userId: 'u', clusterId: 'c' }),
    ).toMatchObject({ alreadyExisted: true });
  });

  it('refuses a place it is not in, and a field left empty', async () => {
    const { keys } = await wired();
    await expect(keys.connect({ ...CONNECT, region: 'moon' })).rejects.toThrow(
      'Acme Boxes has no storage in moon. Choose one of: east, west.',
    );
    await expect(keys.connect({ ...CONNECT, settings: {} })).rejects.toThrow(
      'space is required',
    );
  });

  describe('with a key just made', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('waits for the provider to accept it', async () => {
      const h = await wired({
        refusals: ['InvalidAccessKeyId', 'AccessDenied'],
      });
      const connecting = h.keys.connect(CONNECT);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(await connecting).toMatchObject({ connected: true });
    });

    it('waits for it to write and to delete too, and leaves no bucket', async () => {
      const h = await wired({ unwritable: 2, undeletable: 2 });
      const connecting = h.keys.connect(CONNECT);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(await connecting).toMatchObject({ connected: true });

      const never = await wired({ undeletable: 50 });
      const failed = expect(never.keys.connect(CONNECT)).rejects.toThrow(
        'could not be deleted (not yet)',
      );
      await jest.advanceTimersByTimeAsync(30_000);
      await failed;
    });

    it('says when the place may be off in the account', async () => {
      const h = await wired({
        refusals: Array.from({ length: 50 }, () => 'InvalidAccessKeyId'),
      });
      h.keys.about.regions[1].optIn = true;
      const failed = expect(h.keys.connect(CONNECT)).rejects.toThrow(
        'West (west) also has to be turned on in your account first.',
      );
      await jest.advanceTimersByTimeAsync(30_000);
      await failed;
    });

    it('stops waiting, and does not try again what is not about the key', async () => {
      const refused = await wired({
        refusals: Array.from({ length: 50 }, () => 'AccessDenied'),
      });
      const failed = expect(refused.keys.connect(CONNECT)).rejects.toThrow(
        'cannot create a bucket at Acme Boxes: AccessDenied',
      );
      await jest.advanceTimersByTimeAsync(30_000);
      await failed;

      const other = await wired({ refusals: ['BucketAlreadyExists'] });
      await expect(other.keys.connect(CONNECT)).rejects.toThrow(
        'BucketAlreadyExists',
      );
    });
  });

  it('answers that a key is not accepted yet, where that takes minutes', async () => {
    jest.useFakeTimers();
    const h = await wired({
      refusals: Array.from({ length: 50 }, () => 'SignatureDoesNotMatch'),
    });
    await expect(h.keys.connect(CONNECT)).rejects.toThrow(
      'SignatureDoesNotMatch',
    );
    h.keys.about.settlesInMs = 300_000;
    expect(h.keys.form().settlesInSeconds).toBe(300);
    const failed = expect(h.keys.connect(CONNECT)).rejects.toMatchObject({
      response: { code: 'STORAGE_KEY_NOT_ACCEPTED_YET' },
    });
    await jest.advanceTimersByTimeAsync(25_000);
    await failed;

    const now = await wired({ unwritable: 15 });
    now.keys.about.settlesInMs = 300_000;
    const halfway = expect(now.keys.connect(CONNECT)).rejects.toMatchObject({
      response: { code: 'STORAGE_KEY_NOT_ACCEPTED_YET' },
    });
    await jest.advanceTimersByTimeAsync(25_000);
    await halfway;
    const again = now.keys.connect(CONNECT);
    await jest.advanceTimersByTimeAsync(25_000);
    expect(await again).toMatchObject({ connected: true });
    const [first, second] = now.made.map(({ bucket }) => bucket);
    expect(second).toBe(first);
    jest.useRealTimers();
  });

  it('clears what an earlier try left, and nothing else', async () => {
    const left = await wired({
      files: ['.flui-key-check-1'],
      refusals: ['BucketAlreadyExists'],
    });
    left.keys.about.settlesInMs = 300_000;
    expect(await left.keys.connect(CONNECT)).toMatchObject({ connected: true });

    jest.useFakeTimers();
    const others = await wired({ files: ['.flui-key-check-1', 'photo.jpg'] });
    const kept = expect(others.keys.connect(CONNECT)).rejects.toThrow(
      'could not be deleted (it is not empty)',
    );
    await jest.advanceTimersByTimeAsync(25_000);
    await kept;
    jest.useRealTimers();
  });

  it('says how long a new key can take, and to check one that is not new', async () => {
    jest.useFakeTimers();
    const h = await wired({ refusals: new Array(50).fill('AccessDenied') });
    h.keys.about.settlesInMs = 480_000;
    const failed = expect(h.keys.connect(CONNECT)).rejects.toThrow(
      /up to 8 minutes to work at Acme Boxes: .* If it is not new, check/,
    );
    await jest.advanceTimersByTimeAsync(25_000);
    await failed;
    jest.useRealTimers();
  });

  it('keeps only the key sent last', async () => {
    jest.useFakeTimers();
    const h = await wired({ refusals: ['AccessDenied'] });
    h.keys.about.settlesInMs = 300_000;
    const older = expect(h.keys.connect(CONNECT)).rejects.toThrow(
      'Another Acme Boxes key was sent after this one',
    );
    const newer = h.keys.connect({ ...CONNECT, accessKey: 'NEWER' });
    await jest.advanceTimersByTimeAsync(5_000);
    await older;
    expect(await newer).toMatchObject({ connected: true });
    expect(await h.keys.connected()).toMatchObject({ accessKey: 'NEWER' });
    jest.useRealTimers();
  });

  it('costs what its price list says, in its own currency', async () => {
    await wired();
    expect(moduleStorageCost('acme_object_storage', 100)).toEqual({
      centsPerMonth: null,
      unavailableReason:
        'About $2.50 a month at list prices. Flui does not convert USD to EUR.',
      pricingSource: 'Acme price list, read on 2027-01-01',
    });
    expect(moduleStorageCost('acme_object_storage', 100, 'west')).toBeNull();
    expect(moduleStorageCost('minio', 100)).toBeNull();
  });

  it('is not offered by a module that does not say enough', () => {
    const rule = DESCRIPTOR.objectStorage!;
    const offers = (over: object) =>
      moduleStorageOf({
        ...DESCRIPTOR,
        objectStorage: { ...rule, ...over },
      } as Descriptor);
    expect(offers({ provisioning: 'none' })).toBeNull();
    expect(offers({ connection: undefined })).toBeNull();
    expect(offers({ defaultLocation: 'moon' })).toBeNull();
    expect(
      moduleStorageOf({ ...DESCRIPTOR, objectStorage: undefined }),
    ).toBeNull();
  });
});
