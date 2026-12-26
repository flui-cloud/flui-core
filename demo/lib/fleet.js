'use strict';
const { APPS } = require('./world');
const { TYPES } = require('./provider');

const SYSTEM_MB = 620;
const SYSTEM_CPU_M = 260;
/** What the operating system keeps on every server. */
const KEPT_MB = 420;

/** The share of its disk a server has used; the measurements say the same. */
const DISK_USED = { control: 0.314, worker: 0.092 };

/** Copies the applications ask for while more visitors are simulated. */
const UNDER_LOAD = { storefront: 8, api: 6 };

const iso = (at) => new Date(at).toISOString();

function machines(state, master, at) {
  const type = (name) => TYPES.find((t) => t.name === name) ?? TYPES[0];
  const joined = new Set(state.joinedAt(at));
  return [
    {
      name: master.name,
      ip: master.privateIp,
      type: type(master.type),
      control: true,
      since: master.since,
    },
    ...state.data.servers
      .filter((s) => joined.has(s.name))
      .map((s) => ({
        name: s.name,
        ip: s.private_net[0]?.ip ?? s.public_net.ipv4.ip,
        type: type(s.server_type.name),
        control: false,
        since: state.data.boots[s.name].readyAt,
      })),
  ];
}

/** Puts every copy on the first server with room for it; the rest wait, as they would in a real cluster. */
function placement(state, master, at = state.now()) {
  const loaded = state.loadedAt(at);
  const room = machines(state, master, at).map((m) => ({
    ...m,
    memMb: m.type.memory * 1024 - KEPT_MB - (m.control ? SYSTEM_MB : 180),
    cpuM: m.type.cores * 1000 - (m.control ? SYSTEM_CPU_M : 80),
  }));
  const pods = [];
  const usual = APPS.flatMap((app) =>
    Array.from({ length: app.copies }, (_, index) => ({ app, index })),
  );
  const extra = APPS.flatMap((app) =>
    Array.from(
      {
        length: loaded ? (UNDER_LOAD[app.slug] ?? app.copies) - app.copies : 0,
      },
      (_, i) => ({ app, index: app.copies + i }),
    ),
  );
  const ordered = [...usual, ...extra];
  for (const { app, index } of ordered) {
    const home = room
      .filter((m) => m.memMb >= app.memMb && m.cpuM >= app.cpuM)
      .sort((a, b) => b.memMb - a.memMb)[0];
    if (home) {
      home.memMb -= app.memMb;
      home.cpuM -= app.cpuM;
    }
    pods.push({ app, index, server: home?.name ?? null, ip: home?.ip ?? null });
  }
  return { machines: room, pods };
}

/** Set from the example world, so a log line and the map name the same copy. */
const knownPods = new Map();

function podName(app, index) {
  const usual = knownPods.get(app.id) ?? [];
  if (usual[index]) return usual[index];
  const base = usual[0]?.split('-').slice(0, -1).join('-') ?? app.slug;
  return `${base}-${'x7k2mr9q4wz6'.slice(index, index + 5)}`;
}
module.exports = {
  DISK_USED,
  KEPT_MB,
  iso,
  knownPods,
  machines,
  placement,
  podName,
};
