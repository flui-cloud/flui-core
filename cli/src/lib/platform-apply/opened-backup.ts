import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { SecureKeyFile } from '../platform-dump';
import { fluiCommand } from '../flui-command';

export const CONTROL_PLANE_SQL_FILE = 'flui-control-plane.sql';
export const INSTALL_KEYS_FILE = 'install-keys.env';
export const RETIRE_SQL_FILE = 'retire-old-control-row.sql';
export const CLUSTER_SECRETS_FILE = 'cluster-secrets.json';
export const RESTORE_MANIFEST_FILE = 'restore-manifest.json';
export const SECURE_KEYS_DIR = 'secure-keys';
export const SSH_CA_FILE = 'ssh-ca';

/** The databases a control plane holds, for folders opened before the manifest existed. */
export const DEFAULT_PLATFORM_DATABASES = ['fluicloud', 'zitadel'];
const SERVER_DATABASES = new Set(['postgres', 'template0', 'template1']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RestoreManifest {
  version: 1;
  masterEnvId: string;
  createdAt: string;
  databases: string[];
}

export interface CapturedSecret {
  namespace: string;
  name: string;
  data: Record<string, string>;
}

/** A platform backup ready for the fresh installation: an opened folder, or the sealed package read in memory. */
export interface OpenedBackup {
  /** Where the backup was read from, for messages. */
  origin: string;
  /** Set when the backup sits in plaintext on disk, so the person is told to delete it. */
  plaintextDir?: string;
  sql(): Readable;
  masterEnvId: string;
  createdAt?: string;
  /** Databases the load drops and recreates; the server's own are left out. */
  databases: string[];
  encryptionKey: string;
  sshKeyEncryptionKey?: string;
  zitadelPat?: string;
  zitadelMasterkey?: string;
  secureKeys: SecureKeyFile[];
  sshCa?: { privateKey: string; publicKey: string | null };
}

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    values[line.slice(0, at)] = line.slice(at + 1);
  }
  return values;
}

export function masterEnvIdFromRetireSql(sql: string): string | undefined {
  return /WHERE\s+id\s*=\s*'([^']+)'/i.exec(sql)?.[1];
}

export function restoreManifest(input: {
  masterEnvId: string;
  createdAt: string;
  databases: string[];
}): RestoreManifest {
  return {
    version: 1,
    masterEnvId: input.masterEnvId,
    createdAt: input.createdAt,
    databases: input.databases,
  };
}

export function readOpenedBackup(dirInput: string): OpenedBackup {
  const dir = path.resolve(dirInput);
  const file = (name: string) => path.join(dir, name);
  if (!fs.existsSync(dir)) {
    throw new Error(
      `${dir} does not exist. Open the backup first with \`${fluiCommand('backup platform restore')} --out ${dirInput}\`.`,
    );
  }
  const sqlPath = file(CONTROL_PLANE_SQL_FILE);
  for (const required of [CONTROL_PLANE_SQL_FILE, INSTALL_KEYS_FILE]) {
    if (!fs.existsSync(file(required))) {
      throw new Error(
        `${dir} has no ${required}: it is not a folder written by \`${fluiCommand('backup platform restore')}\`.`,
      );
    }
  }

  const keys = parseEnvFile(fs.readFileSync(file(INSTALL_KEYS_FILE), 'utf-8'));
  const encryptionKey = keys.FLUI_RESTORE_ENCRYPTION_KEY;
  if (!encryptionKey) {
    throw new Error(
      `${INSTALL_KEYS_FILE} carries no FLUI_RESTORE_ENCRYPTION_KEY; open the backup again.`,
    );
  }

  const manifest = readManifest(file(RESTORE_MANIFEST_FILE));
  const masterEnvId =
    manifest?.masterEnvId ?? retireTarget(file(RETIRE_SQL_FILE));
  if (!masterEnvId || !isUuid(masterEnvId)) {
    throw new Error(
      `Could not tell which installation this backup came from: ${RESTORE_MANIFEST_FILE} and ${RETIRE_SQL_FILE} name no cluster id.`,
    );
  }

  const databases = (manifest?.databases ?? DEFAULT_PLATFORM_DATABASES).filter(
    (db) => !SERVER_DATABASES.has(db),
  );

  return {
    origin: dir,
    plaintextDir: dir,
    sql: () => fs.createReadStream(sqlPath),
    masterEnvId,
    createdAt: manifest?.createdAt,
    databases,
    encryptionKey,
    sshKeyEncryptionKey: keys.SSH_KEY_ENCRYPTION_KEY || undefined,
    zitadelPat: keys.ZITADEL_SERVICE_ACCOUNT_PAT || undefined,
    zitadelMasterkey: capturedValue(
      file(CLUSTER_SECRETS_FILE),
      'zitadel-secrets',
      'masterkey',
    ),
    secureKeys: readSecureKeysDir(file(SECURE_KEYS_DIR)),
    sshCa: readSshCa(file(SSH_CA_FILE)),
  };
}

function readSecureKeysDir(root: string): SecureKeyFile[] {
  if (!fs.existsSync(root)) return [];
  const files: SecureKeyFile[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.isFile()) {
        files.push({
          relPath: path.relative(root, at).split(path.sep).join('/'),
          mode: (fs.statSync(at).mode & 0o777).toString(8).padStart(4, '0'),
          contentBase64: fs.readFileSync(at).toString('base64'),
        });
      }
    }
  };
  walk(root);
  return files;
}

function readSshCa(at: string): OpenedBackup['sshCa'] {
  if (!fs.existsSync(at)) return undefined;
  const pub = `${at}.pub`;
  return {
    privateKey: fs.readFileSync(at, 'utf-8'),
    publicKey: fs.existsSync(pub) ? fs.readFileSync(pub, 'utf-8') : null,
  };
}

function readManifest(at: string): RestoreManifest | undefined {
  if (!fs.existsSync(at)) return undefined;
  const parsed = JSON.parse(fs.readFileSync(at, 'utf-8')) as RestoreManifest;
  return parsed?.masterEnvId ? parsed : undefined;
}

function retireTarget(at: string): string | undefined {
  if (!fs.existsSync(at)) return undefined;
  return masterEnvIdFromRetireSql(fs.readFileSync(at, 'utf-8'));
}

function capturedValue(
  at: string,
  secret: string,
  key: string,
): string | undefined {
  if (!fs.existsSync(at)) return undefined;
  const captured = JSON.parse(fs.readFileSync(at, 'utf-8')) as CapturedSecret[];
  return captured.find((s) => s.name === secret)?.data?.[key] || undefined;
}
