import { StorageBackendProvider } from '../enums/storage-backend-provider.enum';

export interface StorageBackendCredentials {
  provider: StorageBackendProvider;
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle?: boolean;
  pathPrefix?: string;
}

export interface HealthResult {
  healthy: boolean;
  latencyMs?: number;
  error?: string;
}

export interface UsageResult {
  bytes: number;
  objectCount: number;
}

export interface ListObjectsResult {
  keys: string[];
  /** The same ones, with when each was written. */
  objects: Array<{ key: string; at: Date }>;
  continuationToken?: string;
  hasMore: boolean;
}

export interface RcloneRemoteConfig {
  type: 's3';
  provider: string;
  env: Record<string, string>;
}

export interface IBackupStorageBackend {
  readonly provider: StorageBackendProvider;

  testConnection(creds: StorageBackendCredentials): Promise<HealthResult>;

  /** Whether the bucket was made now, rather than already there. */
  ensureBucket(creds: StorageBackendCredentials): Promise<boolean>;

  getUsage(
    creds: StorageBackendCredentials,
    prefix?: string,
  ): Promise<UsageResult>;

  listObjects(
    creds: StorageBackendCredentials,
    prefix: string,
    continuationToken?: string,
  ): Promise<ListObjectsResult>;

  deleteObjects(
    creds: StorageBackendCredentials,
    keys: string[],
  ): Promise<void>;

  /** A time-limited GET link for `key` (prefixed by pathPrefix, like uploadFile). */
  presignDownload(
    creds: StorageBackendCredentials,
    key: string,
    ttlSeconds: number,
  ): Promise<string>;

  /** Upload a local file under `key` (prefixed by pathPrefix); returns the full object key. */
  uploadFile(
    creds: StorageBackendCredentials,
    key: string,
    filePath: string,
    contentType?: string,
  ): Promise<string>;

  toRcloneRemote(creds: StorageBackendCredentials): RcloneRemoteConfig;

  /** Abandons the uploads left half-way under `prefix` (not joined to pathPrefix). */
  abortUploadsUnder?(
    creds: StorageBackendCredentials,
    prefix: string,
  ): Promise<number>;

  /** Deletes the bucket only when nothing is left in it; false when something is. */
  deleteBucketIfEmpty?(creds: StorageBackendCredentials): Promise<boolean>;
}
