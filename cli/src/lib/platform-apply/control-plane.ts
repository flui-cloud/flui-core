import { Readable } from 'node:stream';
export const API = 'flui-api';
export const IDENTITY = 'zitadel';
export const WEB = 'flui-web';
export const PLATFORM_SECRETS = 'flui-secrets';
export const IDENTITY_SECRETS = 'zitadel-secrets';
export const PLATFORM_SECRETS_FILE = '00-secrets.yaml';
export const IDENTITY_FILE = '11-zitadel.yaml';
export const SERVER_DB = 'postgres';

/** What the command needs from the fresh installation's cluster. */
export interface ControlPlane {
  readSecret(name: string): Promise<Record<string, string> | null>;
  readConfig(configMap: string, key: string): Promise<string | undefined>;
  /** Unaligned, tuples only; any error rejects. */
  psql(database: string, sql: string): Promise<string>;
  /** Every message psql printed while loading the dump, errors included. */
  loadDump(sql: Readable): Promise<string>;
  /** Null when the deployment does not exist. */
  replicas(deployment: string): Promise<number | null>;
  scale(deployment: string, replicas: number): Promise<void>;
  /** Removes the pods at once instead of waiting out their grace period. */
  removePods(deployment: string): Promise<void>;
  waitReady(deployment: string, timeoutMs: number): Promise<boolean>;
  restart(deployment: string): Promise<void>;
  patchSecret(name: string, values: Record<string, string>): Promise<void>;
  /** Writes the values into the file k3s recreates the Secret from. */
  declareInMasterFile(
    file: string,
    values: Record<string, string>,
  ): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export interface ApplyProgress {
  step(label: string): void;
  done(label: string): void;
}

export type AuthMode = 'oidc' | 'local';

export interface ApplyResult {
  unexpectedLoadErrors: string[];
  expectedLoadErrors: number;
  ownRowPresent: boolean;
  signInRealigned: boolean | null;
  /** The operation the new installation follows the rest of the rebuild with. */
  rebuildOperationId: string | null;
  warnings: string[];
}

export class ApplyStopped extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}
