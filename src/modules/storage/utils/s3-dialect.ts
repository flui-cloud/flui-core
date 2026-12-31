import { GOOGLE_S3 } from '../../providers/implementations/google/object-storage/google-s3-dialect';
import { ORACLE_S3 } from '../../providers/implementations/oracle/object-storage/oracle-s3-dialect';

/** Where an S3-compatible storage departs from what Flui sends by default. */
export interface S3Dialect {
  /** Comparable with `ClusterEntity.provider`. */
  family: string;
  serves(host: string): boolean;
  rcloneProvider?: string;
  checksumsOnlyWhenRequired?: boolean;
  bulkDeleteChecksum?: 'SHA256';
}

const DIALECTS: readonly S3Dialect[] = [GOOGLE_S3, ORACLE_S3];

export function s3EndpointHostname(endpoint?: string | null): string | null {
  const value = endpoint?.trim();
  if (!value) return null;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    return url.hostname.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

export function s3DialectOf(endpoint?: string | null): S3Dialect | null {
  const host = s3EndpointHostname(endpoint);
  if (!host) return null;
  return DIALECTS.find((dialect) => dialect.serves(host)) ?? null;
}

export function s3ClientOptions(endpoint?: string | null): {
  requestChecksumCalculation?: 'WHEN_REQUIRED';
  responseChecksumValidation?: 'WHEN_REQUIRED';
} {
  if (!s3DialectOf(endpoint)?.checksumsOnlyWhenRequired) return {};
  return {
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  };
}

export function s3BulkDeleteOptions(endpoint?: string | null): {
  ChecksumAlgorithm?: 'SHA256';
} {
  const checksum = s3DialectOf(endpoint)?.bulkDeleteChecksum;
  return checksum ? { ChecksumAlgorithm: checksum } : {};
}

export function rcloneS3Provider(
  endpoint: string | null | undefined,
  otherwise = 'Other',
): string {
  return s3DialectOf(endpoint)?.rcloneProvider ?? otherwise;
}
