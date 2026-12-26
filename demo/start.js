'use strict';
const { existsSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { State } = require('./lib/state');
const { providerHandler } = require('./lib/provider');
const { clusterHandler } = require('./lib/cluster');
const { machines, placement } = require('./lib/fleet');
const { measurementsHandler } = require('./lib/measurements');
const { busy, telemetry } = require('./lib/telemetry');
const { front } = require('./lib/front');
const { CLUSTER } = require('./lib/world');
const rt = require('./lib/runtime');

const PORT = Number(process.env.FLUI_DEMO_PORT) || 4280;
const PUBLIC = process.env.FLUI_DEMO_URL || `http://localhost:${PORT}`;
const TOKEN_KEPT_MS = 10 * 60_000;

async function main() {
  const began = Date.now();
  const file = join(rt.DATA, 'state.json');
  const seed = JSON.parse(
    readFileSync(join(rt.DATA, 'seed-state.json'), 'utf8'),
  );
  const master = JSON.parse(readFileSync(join(rt.DATA, 'master.json'), 'utf8'));
  const state = new State(file);
  if (!existsSync(file)) state.restore(seed);
  const own = rt.secrets();
  const env = rt.coreEnv({ ...own, publicUrl: PUBLIC });

  let core = null;
  let resetting = null;
  let token = null;
  const api = `http://127.0.0.1:${rt.PORTS.core}/api/v1`;

  const session = async () => {
    if (token && Date.now() - token.at < TOKEN_KEPT_MS) return token.value;
    const answer = await fetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: rt.EMAIL, password: own.password }),
    });
    if (!answer.ok) throw new Error(`sign-in answered ${answer.status}`);
    token = { at: Date.now(), value: await answer.json() };
    return token.value;
  };

  const known = new Map();
  const authorised = async (headers) => {
    const bearer = headers.authorization ?? headers.cookie;
    if (!bearer) return false;
    if ((known.get(bearer) ?? 0) > Date.now()) return true;
    const { authorization, cookie } = headers;
    const answer = await fetch(`${api}/auth/me`, {
      headers: {
        ...(authorization ? { authorization } : {}),
        ...(cookie ? { cookie } : {}),
      },
    }).catch(() => null);
    if (!answer?.ok) return false;
    if (known.size > 50) known.clear();
    known.set(bearer, Date.now() + 60_000);
    return true;
  };

  const listServers = async () => {
    const { access_token } = await session();
    const cluster = await fetch(`${api}/infrastructure/clusters/${CLUSTER}`, {
      headers: { authorization: `Bearer ${access_token}` },
    }).then((r) => r.json());
    return (cluster.nodes ?? []).map((n) => ({ id: n.id, name: n.serverName }));
  };

  /** Back to the first day: the seeded database is copied again and Flui restarts on it. */
  const reset = async () => {
    await rt.stop(core);
    rt.sql('drop database if exists flui with (force)', 'postgres');
    rt.sql('create database flui template flui_seed', 'postgres');
    state.restore(seed);
    rt.lendIdentity(own);
    token = null;
    known.clear();
    redis = await restartRedis();
    core = await rt.startCore(env);
    watch(core);
  };

  const egress = () => {
    const log = join(rt.DATA, 'egress.log');
    return existsSync(log)
      ? readFileSync(log, 'utf8').split('\n').filter(Boolean)
      : [];
  };

  const control = {
    ready: () => core !== null && resetting === null,
    async answer(method, what) {
      if (method === 'GET' && what === 'state') {
        const { pods } = placement(state, master);
        return {
          simulated: true,
          ready: control.ready(),
          load: state.loadedAt(),
          servers: machines(state, master, state.now()).map((m) => m.name),
          waiting: pods.filter((p) => !p.server).map((p) => p.app.name),
          notSimulated: [...state.unexpected.keys()],
          refusedOutside: egress(),
        };
      }
      if (method !== 'POST') return null;
      if (what === 'load/on' || what === 'load/off') {
        state.setLoad(what === 'load/on');
        return control.answer('GET', 'state');
      }
      if (what === 'next-server/fails') {
        state.data.failNext = true;
        state.save();
        return { simulated: true, nextServerFails: true };
      }
      if (what === 'reset') {
        resetting ??= reset().finally(() => (resetting = null));
        await resetting;
        return control.answer('GET', 'state');
      }
      return null;
    },
  };

  let stopping = false;
  const watch = (p) =>
    p.once('exit', (code) => {
      if (stopping || resetting || p !== core) return;
      console.error(
        `[demo] ${p.label} stopped (${code}). The last lines are in ${join(rt.DATA, 'core.log')}.`,
      );
      process.exit(1);
    });

  const pg = await rt.startPostgres();
  let redis = rt.startRedis();
  const restartRedis = async () => {
    await rt.stop(redis);
    return rt.startRedis();
  };
  rmSync(join(rt.DATA, 'egress.log'), { force: true });
  rt.lendIdentity(own);
  await rt.listen(providerHandler(state), rt.PORTS.provider);
  await rt.listen(clusterHandler(state, master), rt.PORTS.cluster);
  await rt.listen(
    measurementsHandler(state, (now) => busy(state, master, now)),
    rt.PORTS.measurements,
  );

  const world = require('./dist/world.js');
  front({
    web: join(__dirname, 'web'),
    core: { host: '127.0.0.1', port: rt.PORTS.core },
    dashboard: () => ({
      apiBaseUrl: PUBLIC,
      wsUrl: PUBLIC.replace(/^http/, 'ws'),
      authMode: 'local',
      certificateMode: 'production',
      simulation: true,
    }),
    read: telemetry({ state, master, world, listServers }),
    control,
    session,
    authorised,
  }).listen(PORT, '0.0.0.0');

  core = await rt.startCore(env);
  watch(core);
  console.log(
    `Flui demo ready in ${((Date.now() - began) / 1000).toFixed(1)} s: ${PUBLIC}\nEverything in it is simulated. Remove it with: docker rm -f flui-demo`,
  );

  const end = async () => {
    if (stopping) return;
    stopping = true;
    await rt.stop(core);
    await Promise.all([rt.stop(redis), rt.stop(pg, 'SIGINT')]);
    process.exit(0);
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}

main().catch((error) => {
  console.error(`[demo] ${error.stderr?.toString() || error.message}`);
  process.exit(1);
});
