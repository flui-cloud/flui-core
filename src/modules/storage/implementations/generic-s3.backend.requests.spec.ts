import { S3Client } from '@aws-sdk/client-s3';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';
import { StorageBackendCredentials } from '../interfaces/backup-storage-backend.interface';
import { GenericS3Backend } from './generic-s3.backend';

interface Sent {
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
}

const VOLATILE = [
  'authorization',
  'x-amz-date',
  'amz-sdk-invocation-id',
  'x-amz-user-agent',
  'user-agent',
];

function capture(client: S3Client, sent: Sent[]): S3Client {
  client.config.requestHandler = {
    handle: async (request: any) => {
      const headers = { ...request.headers };
      for (const name of VOLATILE) delete headers[name];
      sent.push({
        method: request.method,
        path: request.path,
        query: request.query,
        headers,
      });
      return {
        response: { statusCode: 200, headers: {}, body: Readable.from([]) },
      };
    },
    updateHttpClientConfig: () => undefined,
    httpHandlerConfigs: () => ({}),
    destroy: () => undefined,
  } as any;
  return client;
}

class Captured extends GenericS3Backend {
  readonly sent: Sent[] = [];
  protected buildClient(creds: StorageBackendCredentials): S3Client {
    return capture(super.buildClient(creds), this.sent);
  }
}

/** The client as it was built before any endpoint was told apart. */
class AsBefore extends GenericS3Backend {
  readonly sent: Sent[] = [];
  protected buildClient(creds: StorageBackendCredentials): S3Client {
    return capture(
      new S3Client({
        endpoint: creds.endpoint,
        region: creds.region,
        credentials: {
          accessKeyId: creds.accessKey,
          secretAccessKey: creds.secretKey,
        },
        forcePathStyle: creds.forcePathStyle ?? true,
      }),
      this.sent,
    );
  }
}

const credsFor = (endpoint: string): StorageBackendCredentials => ({
  provider: StorageBackendProvider.GENERIC_S3,
  endpoint,
  region: 'eu-test-1',
  bucket: 'bkt',
  accessKey: 'key',
  secretKey: 'secret',
});

const file = join(mkdtempSync(join(tmpdir(), 's3-sent-')), 'dump');
writeFileSync(file, 'content of a dump');

async function everything(
  backend: GenericS3Backend,
  creds: StorageBackendCredentials,
): Promise<void> {
  await backend.testConnection(creds);
  await backend.testReadWrite(creds);
  await backend.uploadFile(creds, 'a/dump', file);
  await backend.listObjects(creds, 'a');
  await backend.getUsage(creds);
  await backend.deleteObjects(creds, ['a/dump']);
}

const sentBy = async (
  backend: Captured | AsBefore,
  endpoint: string,
): Promise<Sent[]> => {
  await everything(backend, credsFor(endpoint));
  return backend.sent.map((request) => ({
    ...request,
    headers: Object.fromEntries(
      Object.entries(request.headers).filter(
        // testReadWrite writes a random key and content.
        ([name]) =>
          !request.path.includes('flui-key-check') ||
          !['x-amz-checksum-crc32', 'x-amz-content-sha256'].includes(name),
      ),
    ),
    path: request.path.replace(/flui-key-check-[\w-]+/, 'flui-key-check'),
  }));
};

const bulkDelete = (sent: Sent[]): Sent =>
  sent.find((r) => r.method === 'POST' && 'delete' in r.query)!;
const puts = (sent: Sent[]): Sent[] => sent.filter((r) => r.method === 'PUT');
const checksumHeaders = (request: Sent): string[] =>
  Object.keys(request.headers).filter((name) => /checksum|trailer/.test(name));

const GOOGLE = 'https://storage.googleapis.com';
const ORACLE = 'https://ns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com';

describe('what reaches an S3 storage', () => {
  it.each([
    ['AWS', 'https://s3.eu-central-1.amazonaws.com'],
    ['Scaleway', 'https://s3.fr-par.scw.cloud'],
    ['OVH', 'https://s3.gra.io.cloud.ovh.net'],
    ['Hetzner', 'https://fsn1.your-objectstorage.com'],
    ['MinIO', 'http://minio.minio.svc:9000'],
    ['Garage', 'http://garage.garage.svc:3900'],
  ])('is unchanged for %s', async (_name, endpoint) => {
    const now = await sentBy(new Captured(), endpoint);
    expect(now).toEqual(await sentBy(new AsBefore(), endpoint));
    expect(checksumHeaders(bulkDelete(now))).toContain('x-amz-checksum-crc32');
  });

  it('adds nothing to an upload to Google', async () => {
    const sent = await sentBy(new Captured(), GOOGLE);
    expect(puts(sent)).toHaveLength(3);
    for (const request of puts(sent)) {
      expect(checksumHeaders(request)).toEqual([]);
      expect(request.headers['content-encoding']).toBeUndefined();
      expect(request.headers['content-length']).toBeDefined();
    }
  });

  it.each([
    ['Google', GOOGLE],
    ['Oracle', ORACLE],
  ])('sums a bulk delete at %s with SHA-256 only', async (_name, endpoint) => {
    const request = bulkDelete(await sentBy(new Captured(), endpoint));
    expect(request.headers['x-amz-checksum-sha256']).toBeDefined();
    expect(request.headers['x-amz-checksum-crc32']).toBeUndefined();
  });

  it('leaves uploads to Oracle as they were', async () => {
    const now = puts(await sentBy(new Captured(), ORACLE));
    expect(now).toEqual(puts(await sentBy(new AsBefore(), ORACLE)));
  });

  it('asks Google for no checksum in a download link', async () => {
    const link = await new GenericS3Backend().presignDownload(
      credsFor(GOOGLE),
      'a/dump',
      60,
    );
    expect(link).not.toMatch(/checksum/i);
  });
});

describe('deleting files in groups', () => {
  const answering = (xml: string) =>
    new (class extends GenericS3Backend {
      protected buildClient(creds: StorageBackendCredentials): S3Client {
        const client = super.buildClient(creds);
        client.config.requestHandler = {
          handle: async () => ({
            response: {
              statusCode: 200,
              headers: { 'content-type': 'application/xml' },
              body: Readable.from([Buffer.from(xml)]),
            },
          }),
          updateHttpClientConfig: () => undefined,
          httpHandlerConfigs: () => ({}),
          destroy: () => undefined,
        } as any;
        return client;
      }
    })();
  const creds: StorageBackendCredentials = {
    provider: StorageBackendProvider.GENERIC_S3,
    endpoint: 'https://s3.example.org',
    region: 'eu-1',
    bucket: 'copies',
    accessKey: 'a',
    secretKey: 's',
  };

  it('fails when the storage answers that it kept a file', async () => {
    await expect(
      answering(
        '<DeleteResult><Deleted><Key>a</Key></Deleted><Error><Key>b</Key><Code>AccessDenied</Code></Error></DeleteResult>',
      ).deleteObjects(creds, ['a', 'b']),
    ).rejects.toThrow(
      'The storage did not delete 1 of 2 files: AccessDenied on b',
    );
  });

  it('is done when every file is gone', async () => {
    await expect(
      answering(
        '<DeleteResult><Deleted><Key>a</Key></Deleted></DeleteResult>',
      ).deleteObjects(creds, ['a']),
    ).resolves.toBeUndefined();
  });
});
