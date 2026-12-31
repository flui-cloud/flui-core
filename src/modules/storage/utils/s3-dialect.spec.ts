import { GenericS3Backend } from '../implementations/generic-s3.backend';
import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';
import { rcloneS3Provider, s3DialectOf } from './s3-dialect';
import { familyOfEndpoint } from './storage-cloud-family';

describe('S3 dialects', () => {
  it.each([
    ['https://storage.googleapis.com', 'google'],
    ['storage.googleapis.com/', 'google'],
    ['https://bkt.storage.googleapis.com', 'google'],
    [
      'https://ns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com',
      'oracle',
    ],
    [
      'https://ns.compat.objectstorage.eu-frankfurt-1.oci.customer-oci.com',
      'oracle',
    ],
    [
      'https://bkt.vhcompat.objectstorage.eu-frankfurt-1.oci.customer-oci.com',
      'oracle',
    ],
  ])('places %s at %s', (endpoint, family) => {
    expect(familyOfEndpoint(endpoint)).toBe(family);
  });

  it.each([
    'https://s3.eu-central-1.amazonaws.com',
    'https://s3.fr-par.scw.cloud',
    'http://minio.minio.svc:9000',
    'https://evilstorage.googleapis.com.example.com',
    'https://notstorage.googleapis.com',
    'https://objectstorage.eu-frankfurt-1.oraclecloud.com',
    '',
  ])('keeps the default for %s', (endpoint) => {
    expect(s3DialectOf(endpoint)).toBeNull();
    expect(rcloneS3Provider(endpoint)).toBe('Other');
    expect(rcloneS3Provider(endpoint, 'Minio')).toBe('Minio');
  });

  it('names the rclone provider of Google only', () => {
    const remote = (endpoint: string) =>
      new GenericS3Backend().toRcloneRemote({
        provider: StorageBackendProvider.GENERIC_S3,
        endpoint,
        region: 'r',
        bucket: 'b',
        accessKey: 'k',
        secretKey: 's',
      });
    expect(remote('https://storage.googleapis.com').env.provider).toBe('GCS');
    expect(
      remote('https://ns.compat.objectstorage.r1.oraclecloud.com').provider,
    ).toBe('Other');
  });
});
