import type { S3Dialect } from '../../../../storage/utils/s3-dialect';

// https://cloud.google.com/storage/docs/request-endpoints
const HOST = 'storage.googleapis.com';

export const GOOGLE_S3: S3Dialect = {
  family: 'google',
  serves: (host) => host === HOST || host.endsWith(`.${HOST}`),
  rcloneProvider: 'GCS',
  checksumsOnlyWhenRequired: true,
  bulkDeleteChecksum: 'SHA256',
};
