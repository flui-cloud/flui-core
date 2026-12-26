'use strict';
const { send, readJson } = require('./http');
const { SERVER_TYPES } = require('./world');

/** How long a simulated server takes to start and join. */
const BOOT_MS = 9_000;

const LOCATION = {
  id: 1,
  name: 'fsn1',
  description: 'Falkenstein DC Park 1',
  country: 'DE',
  city: 'Falkenstein',
  latitude: 50.47,
  longitude: 12.37,
  network_zone: 'eu-central',
};
const DATACENTER = {
  id: 1,
  name: 'fsn1-dc14',
  description: 'Falkenstein 1',
  location: LOCATION,
  server_types: {
    available: [1, 2, 3],
    available_for_migration: [1, 2, 3],
    supported: [1, 2, 3],
  },
};

const euro = (net) => ({ net: net.toFixed(4), gross: (net * 1.19).toFixed(4) });
const TYPES = SERVER_TYPES.map((t) => ({
  id: t.id,
  name: t.name,
  description: t.name.toUpperCase(),
  cores: t.cores,
  memory: t.memory,
  disk: t.disk,
  cpu_type: 'shared',
  category: 'Shared vCPU',
  architecture: 'x86',
  storage_type: 'local',
  deprecated: false,
  deprecation: null,
  locations: [
    {
      id: 1,
      name: 'fsn1',
      deprecation: null,
      available: true,
      recommended: true,
    },
  ],
  prices: [
    {
      location: 'fsn1',
      price_hourly: euro(t.net / 624),
      price_monthly: euro(t.net),
      included_traffic: 2e13,
      price_per_tb_traffic: euro(1),
    },
  ],
}));

const IMAGE = {
  id: 1,
  name: 'ubuntu-24.04',
  type: 'system',
  status: 'available',
  description: 'Ubuntu 24.04',
  os_flavor: 'ubuntu',
  os_version: '24.04',
  architecture: 'x86',
  labels: {},
  deprecated: null,
  disk_size: 5,
  protection: { delete: false },
};

const meta = (total) => ({
  pagination: {
    page: 1,
    per_page: 50,
    previous_page: null,
    next_page: null,
    last_page: 1,
    total_entries: total,
  },
});
const missing = {
  error: {
    code: 'not_found',
    message: 'not found in the simulation',
    details: null,
  },
};

/**
 * The provider's API as Flui uses it, answered from memory. It reaches nothing:
 * every resource here is a record in {@link State}. A path it does not know is
 * refused and noted, never invented.
 */
function providerHandler(state) {
  const now = () => new Date(state.now()).toISOString();
  const done = (command) => ({
    id: state.nextId(),
    command,
    status: 'success',
    progress: 100,
    started: now(),
    finished: now(),
    resources: [],
    error: null,
  });

  const network = (b) => ({
    id: state.nextId(),
    name: b.name,
    ip_range: b.ip_range,
    subnets: (b.subnets ?? []).map(subnet(b.ip_range)),
    routes: [],
    servers: [],
    load_balancers: [],
    protection: { delete: false },
    labels: b.labels ?? {},
    created: now(),
    expose_routes_to_vswitch: false,
  });
  const subnet = (range) => (s) => ({
    type: 'cloud',
    network_zone: 'eu-central',
    ...s,
    ip_range: s.ip_range ?? range,
    gateway: (s.ip_range ?? range).replace(/\d+\/\d+$/, '1'),
  });

  const freeHost = () => {
    const taken = new Set(
      state.data.servers.map((s) => Number(s.public_net.ipv4.ip.split('.')[3])),
    );
    let host = 11;
    while (taken.has(host)) host += 1;
    return host;
  };

  const server = (b) => {
    const id = state.nextId();
    const host = freeHost();
    const nets = (b.networks ?? [])
      .map((n) => state.data.networks.find((e) => e.id === Number(n)))
      .filter(Boolean);
    for (const n of nets) n.servers.push(id);
    for (const f of b.firewalls ?? []) {
      const known = state.data.firewalls.find(
        (e) => e.id === Number(f.firewall),
      );
      known?.applied_to.push({ type: 'server', server: { id } });
    }
    return {
      id,
      name: b.name,
      status: 'running',
      created: now(),
      public_net: {
        ipv4: { id, ip: `203.0.113.${host}`, blocked: false, dns_ptr: '' },
        ipv6: null,
        floating_ips: [],
        firewalls: (b.firewalls ?? []).map((f) => ({
          id: Number(f.firewall),
          status: 'applied',
        })),
      },
      private_net: nets.map((n) => ({
        network: n.id,
        ip: (n.subnets[0]?.ip_range ?? n.ip_range).replace(
          /\d+\/\d+$/,
          String(host),
        ),
        alias_ips: [],
        mac_address: `86:00:00:00:00:${host.toString(16).padStart(2, '0')}`,
      })),
      server_type:
        TYPES.find(
          (t) => t.name === b.server_type || t.id === Number(b.server_type),
        ) ?? TYPES[0],
      datacenter: DATACENTER,
      location: LOCATION,
      image: IMAGE,
      iso: null,
      rescue_enabled: false,
      locked: false,
      backup_window: null,
      outgoing_traffic: 0,
      ingoing_traffic: 0,
      included_traffic: 2e13,
      protection: { delete: false, rebuild: false },
      labels: b.labels ?? {},
      volumes: [],
      load_balancers: [],
      primary_disk_size: 40,
      placement_group: null,
    };
  };

  const firewall = (b) => ({
    id: state.nextId(),
    name: b.name,
    rules: b.rules ?? [],
    labels: b.labels ?? {},
    created: now(),
    applied_to: (b.apply_to ?? []).slice(),
  });

  const drop = (list, id) => {
    const at = state.data[list].findIndex((e) => e.id === id);
    if (at < 0) return false;
    const [gone] = state.data[list].splice(at, 1);
    if (list === 'servers') {
      delete state.data.boots[gone.name];
      for (const n of state.data.networks)
        n.servers = n.servers.filter((s) => s !== id);
      for (const f of state.data.firewalls)
        f.applied_to = f.applied_to.filter((a) => a.server?.id !== id);
    }
    return true;
  };

  const find = (list, id) => state.data[list].find((e) => e.id === Number(id));

  const NETWORK_ACTIONS = {
    add_subnet: (n, b) => n.subnets.push(subnet(n.ip_range)(b)),
    delete_subnet: (n, b) =>
      (n.subnets = n.subnets.filter((s) => s.ip_range !== b.ip_range)),
    add_route: (n, b) =>
      n.routes.push({ destination: b.destination, gateway: b.gateway }),
    delete_route: (n, b) =>
      (n.routes = n.routes.filter((r) => r.destination !== b.destination)),
    change_ip_range: (n, b) => (n.ip_range = b.ip_range),
  };
  const FIREWALL_ACTIONS = {
    set_rules: (f, b) => (f.rules = b.rules ?? []),
    apply_to_resources: (f, b) => {
      const covered = new Set(f.applied_to.map((a) => a.server?.id));
      f.applied_to.push(
        ...(b.apply_to ?? []).filter((a) => !covered.has(a.server?.id)),
      );
    },
    remove_from_resources: (f, b) => {
      const gone = new Set((b.remove_from ?? []).map((r) => r.server?.id));
      f.applied_to = f.applied_to.filter((a) => !gone.has(a.server?.id));
    },
  };

  return async function answer(req, res) {
    const url = new URL(req.url, 'http://simulation');
    const path = url.pathname.replace(/^\/v1/, '');
    const method = req.method;
    const body = method === 'GET' ? {} : await readJson(req);
    const wanted = url.searchParams.get('name');
    const list = (key, all) => {
      const rows = wanted ? all.filter((e) => e.name === wanted) : all;
      return send(res, 200, { [key]: rows, meta: meta(rows.length) });
    };
    const refuse = () => {
      state.note('provider', `${method} ${path.replace(/\d+/g, ':id')}`);
      return send(res, 404, missing);
    };

    if (method === 'GET') {
      // The demo does not update itself: it is told that there is no list of releases.
      if (path === '/releases.json') return send(res, 404, missing);
      if (path === '/server_types') return list('server_types', TYPES);
      if (path === '/locations') return list('locations', [LOCATION]);
      if (path === '/datacenters') return list('datacenters', [DATACENTER]);
      if (path === '/images') return list('images', [IMAGE]);
      if (path === '/volumes') return list('volumes', []);
      if (path === '/pricing') {
        return send(res, 200, {
          pricing: {
            currency: 'EUR',
            vat_rate: '19.00',
            server_types: TYPES.map((t) => ({
              id: t.id,
              name: t.name,
              prices: t.prices,
            })),
            primary_ips: [],
            floating_ips: [],
            load_balancer_types: [],
            volume: { price_per_gb_month: euro(0.044) },
            image: { price_per_gb_month: euro(0.0119) },
            floating_ip: { price_monthly: euro(3) },
            traffic: { price_per_tb: euro(1) },
            server_backup: { percentage: '20.00' },
          },
        });
      }
    }

    const at =
      /^\/(networks|servers|firewalls|ssh_keys)(?:\/(\d+)(?:\/actions(?:\/(\w+))?)?)?$/.exec(
        path,
      );
    if (!at) return refuse();
    const [, kind, id, action] = at;
    const key = kind === 'ssh_keys' ? 'sshKeys' : kind;
    const single = {
      networks: 'network',
      servers: 'server',
      firewalls: 'firewall',
      ssh_keys: 'ssh_key',
    }[kind];

    if (!id) {
      if (method === 'GET') return list(kind, state.data[key]);
      if (method !== 'POST') return refuse();
      if (kind === 'servers') {
        const made = server(body);
        state.data.servers.push(made);
        state.data.boots[made.name] = {
          readyAt: state.data.failNext ? null : state.now() + BOOT_MS,
        };
        state.data.failNext = false;
        state.save();
        return send(res, 201, {
          server: made,
          action: done('create_server'),
          next_actions: [],
          root_password: null,
        });
      }
      const made =
        kind === 'networks'
          ? network(body)
          : kind === 'firewalls'
            ? firewall(body)
            : {
                id: state.nextId(),
                name: body.name,
                public_key: body.public_key,
                fingerprint: 'simulated',
                labels: body.labels ?? {},
                created: now(),
              };
      state.data[key].push(made);
      state.save();
      return send(res, 201, {
        [single]: made,
        ...(kind === 'firewalls'
          ? { actions: [done('set_firewall_rules')] }
          : {}),
      });
    }

    const found = find(key, id);
    if (!found) return send(res, 404, missing);
    if (action) {
      const known = { networks: NETWORK_ACTIONS, firewalls: FIREWALL_ACTIONS }[
        kind
      ]?.[action];
      if (method !== 'POST' || !known) return refuse();
      known(found, body);
      state.save();
      const action_ = done(action);
      return send(
        res,
        201,
        kind === 'firewalls' ? { actions: [action_] } : { action: action_ },
      );
    }
    if (path.endsWith('/actions'))
      return method === 'GET'
        ? send(res, 200, { actions: [], meta: meta(0) })
        : refuse();
    if (method === 'GET') return send(res, 200, { [single]: found });
    if (method === 'PUT') {
      if (body.name) found.name = body.name;
      if (body.labels) found.labels = body.labels;
      state.save();
      return send(res, 200, { [single]: found });
    }
    if (method === 'DELETE') {
      drop(key, found.id);
      state.save();
      return kind === 'servers'
        ? send(res, 200, { action: done('delete_server') })
        : send(res, 204);
    }
    return refuse();
  };
}

module.exports = { providerHandler, BOOT_MS, TYPES };
