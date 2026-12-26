'use strict';
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { USER_KEY_NAME } = require('./world');

const PORTS = {
  core: 3000,
  provider: 9100,
  cluster: 9200,
  measurements: 9090,
  postgres: 5432,
  redis: 6379,
};
const DATA = process.env.FLUI_DEMO_DATA ?? '/demo/data';
const PG = join(DATA, 'pg');
const EMAIL = 'you@flui.demo';
/** Seals the values below in the seeded database: a made-up provider key and the address of the simulated cluster. */
const SEED_KEY = createHash('sha256')
  .update('flui-demo: seals simulated values only')
  .digest('hex');

const quiet = { stdio: ['ignore', 'ignore', 'pipe'] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Secrets of this copy of the demo, made at its first start. */
function secrets() {
  const file = join(DATA, 'secrets.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const made = {
    jwt: randomBytes(48).toString('hex'),
    password: randomBytes(24).toString('base64url'),
    agentKey: `flui_${randomUUID()}`,
  };
  writeFileSync(file, JSON.stringify(made), { mode: 0o600 });
  return made;
}

const sql = (text, db = 'flui') =>
  execFileSync(
    'psql',
    [
      '-h',
      '127.0.0.1',
      '-U',
      'flui',
      '-d',
      db,
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();

const PG_SETTINGS = {
  listen_addresses: '127.0.0.1',
  unix_socket_directories: DATA,
  shared_buffers: '24MB',
  max_connections: '40',
  work_mem: '2MB',
  maintenance_work_mem: '16MB',
  fsync: 'off',
  synchronous_commit: 'off',
  full_page_writes: 'off',
  wal_level: 'minimal',
  max_wal_senders: '0',
  min_wal_size: '32MB',
  max_wal_size: '64MB',
  jit: 'off',
  autovacuum_naptime: '10min',
  max_parallel_workers_per_gather: '0',
  max_worker_processes: '1',
};

const child = (name, command, args, options = {}) => {
  const p = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
  p.label = name;
  return p;
};

async function startPostgres() {
  rmSync(join(PG, 'postmaster.pid'), { force: true });
  const p = child('postgres', 'postgres', [
    '-D',
    PG,
    '-p',
    String(PORTS.postgres),
    ...Object.entries(PG_SETTINGS).flatMap(([k, v]) => ['-c', `${k}=${v}`]),
  ]);
  p.stdout.resume();
  p.stderr.resume();
  for (let i = 0; i < 150; i += 1) {
    try {
      execFileSync('pg_isready', ['-h', '127.0.0.1', '-q'], quiet);
      return p;
    } catch {
      await wait(100);
    }
  }
  throw new Error('the database did not start');
}

function startRedis() {
  const p = child('redis', 'valkey-server', [
    '--port',
    String(PORTS.redis),
    '--bind',
    '127.0.0.1',
    '--save',
    '',
    '--appendonly',
    'no',
    '--maxmemory',
    '48mb',
    '--maxmemory-policy',
    'noeviction',
    '--dir',
    DATA,
  ]);
  p.stdout.resume();
  p.stderr.resume();
  return p;
}

function coreEnv({ jwt, password, publicUrl }) {
  return {
    PATH: process.env.PATH,
    HOME: DATA,
    NODE_ENV: 'production',
    NODE_OPTIONS: `--require ${join(__dirname, 'egress.js')} --max-old-space-size=${process.env.FLUI_DEMO_HEAP_MB ?? '256'}`,
    FLUI_DEMO_EGRESS_LOG: join(DATA, 'egress.log'),
    PORT: String(PORTS.core),
    AUTH_MODE: 'local',
    DB_HOST: '127.0.0.1',
    DB_PORT: String(PORTS.postgres),
    DB_USERNAME: 'flui',
    DB_PASSWORD: 'local',
    DB_NAME: 'flui',
    DB_SSL: 'false',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(PORTS.redis),
    JWT_SECRET: jwt,
    ENCRYPTION_KEY: SEED_KEY,
    SSH_KEY_ENCRYPTION_KEY: SEED_KEY,
    SSH_KEYS_PATH: join(DATA, 'keys'),
    ADMIN_EMAIL: EMAIL,
    ADMIN_PASSWORD: password,
    CORS_ORIGINS: publicUrl,
    FRONTEND_URL: publicUrl,
    DASHBOARD_URL: publicUrl,
    PUBLIC_API_URL: publicUrl,
    API_BASE_URL: publicUrl,
    MCP_SELF_API_URL:
      process.env.FLUI_DEMO_SELF_URL ??
      `http://127.0.0.1:${process.env.FLUI_DEMO_PORT || 4280}/api/v1`,
    HETZNER_API_BASE_PATH: `http://127.0.0.1:${PORTS.provider}/v1`,
    VOPS_CATALOGUE_ENABLED: 'false',
    FLUI_RELEASES_URL: `http://127.0.0.1:${PORTS.provider}/v1/releases.json`,
    FLUI_VULN_FEED_URL: '',
    FLUI_WG_ENABLED: 'false',
    // A person watches: the group looks again every ten seconds instead of every minute.
    SCALING_RECONCILE_CRON: '*/10 * * * * *',
    TZ: 'UTC',
  };
}

// A slow computer needs far longer than the few seconds measured on a recent one.
const START_LIMIT_MS = 180_000;

async function startCore(
  env,
  {
    main = process.env.FLUI_DEMO_CORE ?? '/app/dist/main.js',
    cwd = '/app',
    log = join(DATA, 'core.log'),
  } = {},
) {
  const { createWriteStream } = require('node:fs');
  const p = child('core', process.execPath, [main], { env, cwd });
  const out = createWriteStream(log, { flags: 'w' });
  p.stdout.pipe(out);
  p.stderr.pipe(out);
  let ended = false;
  p.once('exit', () => (ended = true));
  const until = Date.now() + START_LIMIT_MS;
  while (Date.now() < until && !ended) {
    try {
      const answer = await fetch(
        `http://127.0.0.1:${PORTS.core}/api/v1/health/ping`,
      );
      if (answer.ok) return p;
    } catch {
      // Not listening yet.
    }
    await wait(150);
  }
  throw new Error(`Flui did not start: see ${log}`);
}

const stop = (p, signal = 'SIGTERM') =>
  new Promise((resolve) => {
    if (!p || p.exitCode !== null || p.signalCode !== null) return resolve();
    const hard = setTimeout(() => p.kill('SIGKILL'), 8000);
    p.once('exit', () => {
      clearTimeout(hard);
      resolve();
    });
    p.kill(signal);
  });

const listen = (handler, port) =>
  new Promise((resolve, reject) => {
    const server = createServer((req, res) =>
      handler(req, res).catch(() => res.destroy()),
    );
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });

/** The agent's key for this copy only: it reads, and proposes changes a person answers. */
const AGENT_SCOPES = 'mcp:infra:read,mcp:infra:write,mcp:app:read';

function lendIdentity({ password, agentKey }) {
  const bcrypt = require(
    process.env.FLUI_DEMO_BCRYPT ?? '/app/node_modules/bcrypt',
  );
  const hash = bcrypt.hashSync(password, 8);
  const key = createHash('sha256').update(agentKey).digest('hex');
  sql(`update users set "passwordHash"='${hash}' where "isAdmin";
delete from api_keys where name='${USER_KEY_NAME}';
insert into api_keys(key,name,"userId",scopes) select '${key}','${USER_KEY_NAME}',id::text,'${AGENT_SCOPES}' from users where "isAdmin";`);
}

module.exports = {
  DATA,
  EMAIL,
  PG,
  PORTS,
  SEED_KEY,
  coreEnv,
  lendIdentity,
  listen,
  secrets,
  sql,
  startCore,
  startPostgres,
  startRedis,
  stop,
  wait,
  mkdirSync,
};
