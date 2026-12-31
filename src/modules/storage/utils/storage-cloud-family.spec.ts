import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';
import { cloudFamilyOfStorage, familyOfEndpoint } from './storage-cloud-family';

const GENERIC = StorageBackendProvider.GENERIC_S3;

describe('the cloud a destination sits on', () => {
  it.each([
    ['https://s3.amazonaws.com', 'aws'],
    ['https://s3.eu-central-1.amazonaws.com/', 'aws'],
    ['https://S3.EU-WEST-1.AMAZONAWS.COM.', 'aws'],
    ['s3.cn-north-1.amazonaws.com.cn', 'aws'],
    ['https://s3.eusc-de-east-1.amazonaws.eu', 'aws'],
    ['https://s3.fr-par.scw.cloud', 'scaleway'],
    ['https://s3.gra.io.cloud.ovh.net', 'ovh'],
    ['https://fsn1.your-objectstorage.com:443', 'hetzner'],
  ])('places a generic bucket at %s on %s', (endpoint, family) => {
    expect(cloudFamilyOfStorage(GENERIC, endpoint)).toBe(family);
  });

  it.each([
    'https://amazonaws.com.example.org',
    'https://notamazonaws.com',
    'https://s3.amazonaws.com@minio.example.org',
    'https://minio.example.org/amazonaws.com',
    'http://10.0.0.5:9000',
    'not a url',
    '',
  ])('does not place %s', (endpoint) => {
    expect(familyOfEndpoint(endpoint)).toBeNull();
  });

  it('trusts the declared kind of storage over the endpoint', () => {
    expect(
      cloudFamilyOfStorage(
        StorageBackendProvider.OVH_OBJECT_STORAGE,
        'https://s3.amazonaws.com',
      ),
    ).toBe('ovh');
    expect(cloudFamilyOfStorage(GENERIC)).toBeNull();
  });
});
