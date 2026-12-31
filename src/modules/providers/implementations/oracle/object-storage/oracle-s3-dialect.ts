import type { S3Dialect } from '../../../../storage/utils/s3-dialect';

// https://docs.oracle.com/en-us/iaas/Content/Object/Concepts/dedicatedendpoints.htm
// https://docs.oracle.com/en-us/iaas/Content/Object/s3-virtual-style.htm
const HOST =
  /(^|\.)(vh)?compat\.objectstorage\.[a-z0-9-]+\.(oraclecloud\.com|oci\.customer-oci\.com)$/;

export const ORACLE_S3: S3Dialect = {
  family: 'oracle',
  serves: (host) => HOST.test(host),
  bulkDeleteChecksum: 'SHA256',
};
