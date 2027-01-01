import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { BackupEngineClass } from '../../backups/enums/backup-engine-class.enum';
import { CredentialType } from '../../management/entities/credentials.entity';
import { GenericS3Backend } from '../../storage/implementations/generic-s3.backend';
import { HetznerObjectStorageConnectionService } from '../implementations/hetzner/object-storage/hetzner-object-storage-connection.service';
import { ScalewayObjectStorageConnectionService } from '../implementations/scaleway/object-storage/scaleway-object-storage-connection.service';

const pair = (accessKey: string) => ({
  accessKey,
  secretKey: `${accessKey}-secret`,
});
const NEW = pair('NEW');

interface S3Call {
  constructor: { name: string };
  input: { Bucket: string; Key?: string; Body?: unknown };
}

/** The real backend over a store in memory, so each refusal is a real one. */
function fakeS3(
  setup: {
    buckets?: string[];
    /** Operations refused, per access key. */
    deny?: Record<string, string[]>;
    /** Buckets an access key does not see. */
    closed?: Record<string, string[]>;
    wrongContent?: boolean;
    leavesBehind?: boolean;
  } = {},
) {
  const buckets = new Set(setup.buckets ?? []);
  const objects = new Map<string, unknown>();
  const backend = new GenericS3Backend();
  const refuse = (message: string, httpStatusCode: number) =>
    Object.assign(new Error(message), { $metadata: { httpStatusCode } });
  const send = async (accessKey: string, call: S3Call) => {
    const operation = call.constructor.name.replace('Command', '');
    const { Bucket, Key, Body } = call.input;
    if (setup.deny?.[accessKey]?.includes(operation)) {
      throw refuse(`${operation} denied`, 403);
    }
    if (setup.closed?.[accessKey]?.includes(Bucket)) {
      throw refuse('AccessDenied', 403);
    }
    if (operation === 'CreateBucket') buckets.add(Bucket);
    if (!buckets.has(Bucket)) throw refuse('NoSuchBucket', 404);
    const path = `${Bucket}/${Key}`;
    if (operation === 'PutObject') objects.set(path, Body);
    if (operation === 'DeleteObject') objects.delete(path);
    if (operation === 'DeleteBucket') buckets.delete(Bucket);
    if (operation === 'GetObject') {
      const text = setup.wrongContent ? 'something else' : objects.get(path);
      return { Body: { transformToString: async () => text } };
    }
    if (operation === 'ListObjectsV2') {
      const held = [...objects.keys()].filter((k) =>
        k.startsWith(`${Bucket}/`),
      );
      return {
        Contents: setup.leavesBehind
          ? [{ Key: 'x' }]
          : held.map((Key) => ({ Key })),
      };
    }
    return {};
  };
  Object.assign(backend, {
    buildClient: (creds: { accessKey: string }) => ({
      send: (call: S3Call) => send(creds.accessKey, call),
    }),
  });
  return { backend, buckets, objects };
}

function destination(
  id: string,
  accessKey: string,
  metadata: Record<string, unknown> = { autoProvisioned: true },
) {
  return {
    id,
    name: `dest-${id}`,
    bucket: `bucket-${id}`,
    endpoint: 'https://storage.example',
    region: 'fr-par',
    forcePathStyle: false,
    accessKeyEncrypted: accessKey,
    secretKeyEncrypted: `${accessKey}-secret`,
    metadata,
  };
}

const PROVIDERS = {
  scaleway: ScalewayObjectStorageConnectionService,
  hetzner: HetznerObjectStorageConnectionService,
};
type Provider = keyof typeof PROVIDERS;

interface Job {
  policyId: string;
  status: string;
  createdAt: Date;
}

function make(
  provider: Provider,
  setup: {
    storage?: string;
    account?: string | null;
    destinations?: ReturnType<typeof destination>[];
    policies?: Array<{
      destinationId: string;
      policy: Record<string, unknown>;
    }>;
    jobs?: Job[];
    s3?: Parameters<typeof fakeS3>[0];
  } = {},
) {
  const row = (purpose: CredentialPurpose, accessKey: string) => ({
    id: `${purpose}-${accessKey}`,
    purpose,
    credential_type: CredentialType.ACCESS_KEY_SECRET,
    encrypted_access_key: accessKey,
    encrypted_token: `${accessKey}-secret`,
    label: 'x (nbg1)',
  });
  const account = setup.account === undefined ? 'ACCOUNT' : setup.account;
  let saved = [
    ...(account && provider === 'scaleway'
      ? [row(CredentialPurpose.COMPUTE, account)]
      : []),
    ...(setup.storage
      ? [row(CredentialPurpose.OBJECT_STORAGE, setup.storage)]
      : []),
  ];
  const destinations = setup.destinations ?? [];
  const s3 = fakeS3({
    buckets: destinations.map((d) => d.bucket),
    ...setup.s3,
  });
  const jobs = setup.jobs ?? [];
  const same = (v: string) => v;
  const service = new PROVIDERS[provider](
    {
      findByProviderAndPurpose: async (_p: string, purpose: string) =>
        saved.filter((t) => t.purpose === purpose),
      createToken: async (
        _p: string,
        _l: string,
        _n: string,
        _secret: string,
        o: { encryptedAccessKey: string; purpose: CredentialPurpose },
      ) => {
        const created = row(o.purpose, o.encryptedAccessKey);
        saved.push(created);
        return created;
      },
      deleteToken: async (id: string) => {
        saved = saved.filter((t) => t.id !== id);
      },
    } as never,
    { decryptKeyFromString: same, encryptKeyToString: same } as never,
    s3.backend,
    { decrypt: same, encrypt: same } as never,
    {
      find: async () => destinations,
      update: async (id: string, patch: object) => {
        Object.assign(destinations.find((d) => d.id === id)!, patch);
      },
    } as never,
    {
      find: async ({
        where,
      }: {
        where: { destinationId: { value: string[] } };
      }) =>
        (setup.policies ?? []).filter((l) =>
          where.destinationId.value.includes(l.destinationId),
        ),
    } as never,
    {
      count: async ({
        where,
      }: {
        where: { policyId: string; status: string; createdAt: { value: Date } };
      }) =>
        jobs.filter(
          (j) =>
            j.policyId === where.policyId &&
            j.status === where.status &&
            j.createdAt > where.createdAt.value,
        ).length,
    } as never,
  );
  return {
    service,
    s3,
    destinations,
    jobs,
    storageKeys: () =>
      saved
        .filter((t) => t.purpose === CredentialPurpose.OBJECT_STORAGE)
        .map((t) => t.encrypted_access_key),
  };
}

const message = (work: Promise<unknown>) =>
  work.then(
    () => 'accepted',
    (e: Error) => e.message,
  );

const EACH: Array<[Provider]> = [['scaleway'], ['hetzner']];

describe.each(EACH)('connecting a storage key for %s', (provider) => {
  it('takes the place of the previous one, and leaves nothing behind', async () => {
    const h = make(provider, { storage: 'OLD' });
    await h.service.connect(NEW);
    expect(h.storageKeys()).toEqual(['NEW']);
    expect([...h.s3.buckets]).toEqual([]);
    expect(h.s3.objects.size).toBe(0);
  });

  it.each([
    ['create a bucket', 'CreateBucket'],
    ['write', 'PutObject'],
    ['read', 'GetObject'],
    ['delete an object', 'DeleteObject'],
    ['delete a bucket', 'DeleteBucket'],
  ])('refuses a key that cannot %s', async (_what, operation) => {
    const h = make(provider, { s3: { deny: { NEW: [operation] } } });
    expect(await message(h.service.connect(NEW))).toContain(
      `${operation} denied`,
    );
    expect(h.storageKeys()).toEqual([]);
  });

  it('refuses a key that reads back something else', async () => {
    const h = make(provider, { s3: { wrongContent: true } });
    expect(await message(h.service.connect(NEW))).toMatch(/read back/);
  });

  it.each([
    ['its object could not be deleted', { deny: { NEW: ['DeleteObject'] } }],
    ['it could not be deleted', { deny: { NEW: ['DeleteBucket'] } }],
    ['something is left in it', { leavesBehind: true }],
  ])('names the test bucket left there when %s', async (_why, s3) => {
    const h = make(provider, { s3 });
    const said = await message(h.service.connect(NEW));
    const [left] = [...h.s3.buckets];
    expect(left).toMatch(/^flui-backups-probe-/);
    expect(said).toContain(left);
    expect(h.storageKeys()).toEqual([]);
  });

  it.each([
    ['open', { closed: { NEW: ['bucket-a'] } }],
    ['read', { deny: { NEW: ['GetObject'] } }],
  ])(
    'refuses a key that cannot %s a bucket the backups are in',
    async (_what, s3) => {
      const h = make(provider, {
        storage: 'OLD',
        destinations: [destination('a', 'OLD')],
        s3: { buckets: ['bucket-a'], ...s3 },
      });
      expect(await message(h.service.connect(NEW))).not.toBe('accepted');
      expect(h.storageKeys()).toEqual(['OLD']);
    },
  );

  it.each([
    ['nobody can open any more', 'OLD', {}, { buckets: [] }],
    [
      'the owner gave their own key for',
      'THEIRS',
      {},
      { buckets: ['bucket-a'], closed: { NEW: ['bucket-a'] } },
    ],
  ])('is not held back by a bucket %s', async (_w, key, metadata, s3) => {
    const h = make(provider, {
      storage: 'OLD',
      destinations: [destination('a', key, metadata)],
      s3,
    });
    expect(await message(h.service.connect(NEW))).toBe('accepted');
  });

  it('says which destinations still hold the key it replaced', async () => {
    const h = make(provider, {
      storage: 'OLD',
      destinations: [destination('a', 'OLD')],
    });
    await h.service.connect(NEW);
    expect(h.destinations[0].accessKeyEncrypted).toBe('OLD');
    const status = await h.service.status(true);
    expect(status.warning).toContain(
      `flui provider keys ${provider} --update-destinations`,
    );
    expect(status.destinations).toEqual([
      { id: 'a', name: 'dest-a', bucket: 'bucket-a', key: 'previous' },
    ]);
  });
});

describe('connecting a storage key for Scaleway', () => {
  it('refuses the account key itself: nothing would be narrower', async () => {
    const h = make('scaleway');
    expect(await message(h.service.connect(pair('ACCOUNT')))).toMatch(
      /whole Scaleway account/,
    );
  });
});

describe('the status', () => {
  it('warns while backups use the account key', async () => {
    const status = await make('scaleway').service.status(true);
    expect(status).toMatchObject({ connected: false, source: 'account' });
    expect(status.warning).toContain('--for storage');
  });

  it('has nothing to warn about once every copy is the storage key', async () => {
    const status = await make('scaleway', {
      storage: 'STORAGE',
      destinations: [destination('a', 'STORAGE')],
    }).service.status(true);
    expect(status).toMatchObject({ connected: true, source: 'storage' });
    expect(status.warning).toBeUndefined();
  });

  it('gives only numbers to somebody who does not see the whole installation', async () => {
    const h = make('scaleway', {
      storage: 'STORAGE',
      destinations: [
        destination('a', 'ACCOUNT'),
        destination('b', 'OLD', { followsProviderKey: true }),
        destination('c', 'THEIRS', {}),
      ],
    });
    const status = await h.service.status(false);
    expect(status.counts).toEqual({
      storage: 0,
      account: 1,
      previous: 1,
      own: 1,
      databases: 0,
    });
    expect(JSON.stringify(status)).not.toMatch(/dest-|bucket-/);
  });
});

describe('giving the key in use to destinations that hold an older one', () => {
  it('replaces the account key, and leaves a key the owner gave', async () => {
    const h = make('scaleway', {
      storage: 'STORAGE',
      destinations: [
        destination('a', 'ACCOUNT', { autoProvisioned: true, layout: 'x' }),
        destination('b', 'THEIRS', {}),
        destination('c', 'STORAGE'),
      ],
    });
    const result = await h.service.updateDestinations();
    expect(result.updated.map((d) => d.id)).toEqual(['a']);
    expect(h.destinations.map((d) => d.accessKeyEncrypted)).toEqual([
      'STORAGE',
      'THEIRS',
      'STORAGE',
    ]);
    expect(h.destinations[0].metadata).toMatchObject({
      layout: 'x',
      followsProviderKey: true,
    });
  });

  it.each([
    ['open', { closed: { STORAGE: ['bucket-a'] } }],
    ['read', { deny: { STORAGE: ['GetObject'] } }],
  ])('leaves one whose bucket the key cannot %s', async (_what, s3) => {
    const h = make('scaleway', {
      storage: 'STORAGE',
      destinations: [destination('a', 'ACCOUNT')],
      s3: { buckets: ['bucket-a'], ...s3 },
    });
    const result = await h.service.updateDestinations();
    expect(result.refused.map((d) => d.id)).toEqual(['a']);
    expect(h.destinations[0].accessKeyEncrypted).toBe('ACCOUNT');
  });

  it('gives the account key in use where no storage key is connected', async () => {
    const h = make('scaleway', {
      account: 'ACCOUNT-2',
      destinations: [
        destination('a', 'ACCOUNT-1'),
        destination('b', 'ACCOUNT-2'),
      ],
    });
    expect((await h.service.status(true)).warning).toContain(
      '--update-destinations',
    );
    const result = await h.service.updateDestinations();
    expect(result.updated).toEqual([
      expect.objectContaining({ id: 'a', key: 'account' }),
    ]);
    expect(h.destinations[0].accessKeyEncrypted).toBe('ACCOUNT-2');
  });

  it('needs some key to give', async () => {
    expect(
      await message(make('hetzner').service.updateDestinations()),
    ).toContain('flui provider connect hetzner --for storage');
  });
});

describe('the databases that keep the old key beside them', () => {
  const policy = (
    id: string,
    destinationId: string,
    extra: Record<string, unknown> = {},
  ) => ({
    destinationId,
    policy: {
      id,
      name: `db-${id}`,
      engineClass: BackupEngineClass.DATABASE,
      enabled: true,
      createdAt: new Date('2020-01-01'),
      ...extra,
    },
  });
  const later = () => new Date(Date.now() + 60_000);

  it('are still listed when the update stopped half-way and was run again', async () => {
    const h = make('scaleway', {
      storage: 'STORAGE',
      destinations: [destination('1', 'ACCOUNT'), destination('2', 'ACCOUNT')],
      policies: [policy('one', '1'), policy('two', '2')],
    });
    const probe = h.s3.backend.testReadWrite?.bind(h.s3.backend);
    const stops = jest
      .spyOn(h.s3.backend, 'testReadWrite')
      .mockImplementation(async (creds) => {
        if (creds.bucket === 'bucket-2') throw new Error('process stopped');
        return probe(creds);
      });
    await message(h.service.updateDestinations());
    stops.mockRestore();

    const again = await h.service.updateDestinations();
    expect(again.databases.map((d) => d.name)).toEqual(['db-one', 'db-two']);
    const status = await h.service.status(true);
    expect(status.databases?.map((d) => d.name)).toEqual(['db-one', 'db-two']);
    expect(status.warning).toMatch(/Do not revoke/);
  });

  it('leave the list with a backup that succeeded, not with one that failed', async () => {
    const h = make('scaleway', {
      storage: 'STORAGE',
      destinations: [destination('1', 'ACCOUNT')],
      policies: [
        policy('done', '1'),
        policy('failed', '1'),
        policy('paused', '1', { enabled: false }),
        policy('files', '1', { engineClass: BackupEngineClass.VOLUME_COPY }),
        policy('newer', '1', { createdAt: later() }),
      ],
    });
    await h.service.updateDestinations();
    h.jobs.push(
      { policyId: 'done', status: 'completed', createdAt: later() },
      { policyId: 'failed', status: 'failed', createdAt: later() },
      {
        policyId: 'paused',
        status: 'completed',
        createdAt: new Date('2021-01-01'),
      },
    );
    const { databases, counts } = await h.service.status(true);
    expect(databases?.map((d) => [d.name, d.enabled])).toEqual([
      ['db-failed', true],
      ['db-paused', false],
    ]);
    expect(counts.databases).toBe(2);
  });
});
