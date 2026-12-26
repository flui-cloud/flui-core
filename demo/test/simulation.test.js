'use strict';
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, test } = require('node:test');
const { State } = require('../lib/state');
const { providerHandler, BOOT_MS } = require('../lib/provider');
const { clusterHandler } = require('../lib/cluster');
const { placement } = require('../lib/fleet');
const { allowed } = require('../lib/fence');
const { front, labelBody } = require('../lib/front');
const { CLUSTER } = require('../lib/world');
const catalogue = require('../../try/catalogue.json');

const master = {
  name: 'production-1',
  type: 'cx33',
  privateIp: '10.10.1.11',
  since: 0,
};
const open = [];
const listen = (handler) =>
  new Promise((resolve) => {
    const server = createServer(handler).listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${server.address().port}`),
    );
    open.push(server);
  });
after(() =>
  open.forEach((s) => {
    s.close();
    s.closeAllConnections();
  }),
);

let clock = 1_000_000;
let state;
let provider;
let cluster;
before(async () => {
  state = new State(null, () => clock);
  provider = await listen(providerHandler(state));
  cluster = await listen(clusterHandler(state, master));
});
const ask = async (method, path, body) => {
  const answer = await fetch(`${provider}/v1${path}`, {
    method,
    body: body && JSON.stringify(body),
  });
  return {
    status: answer.status,
    body: answer.status === 204 ? null : await answer.json(),
  };
};
const kube = async (path, method = 'GET') => {
  const answer = await fetch(cluster + path, { method });
  return { status: answer.status, body: await answer.json() };
};

test('a bought server joins the network it was bought in, and gives everything back when it goes', async () => {
  const { network } = (
    await ask('POST', '/networks', {
      name: 'n',
      ip_range: '10.10.0.0/16',
      subnets: [{ ip_range: '10.10.1.0/24' }],
    })
  ).body;
  const { firewall } = (
    await ask('POST', '/firewalls', { name: 'f', rules: [] })
  ).body;
  const { server } = (
    await ask('POST', '/servers', {
      name: 'w-1',
      server_type: 'cx33',
      networks: [network.id],
      firewalls: [{ firewall: firewall.id }],
    })
  ).body;
  assert.match(server.private_net[0].ip, /^10\.10\.1\./);
  assert.match(
    server.public_net.ipv4.ip,
    /^203\.0\.113\./,
    'only addresses reserved for documentation',
  );
  await ask('POST', `/firewalls/${firewall.id}/actions/apply_to_resources`, {
    apply_to: [{ type: 'server', server: { id: server.id } }],
  });
  assert.equal(
    (await ask('GET', `/firewalls/${firewall.id}`)).body.firewall.applied_to
      .length,
    1,
    'covered once, however often it is applied',
  );
  await ask('DELETE', `/servers/${server.id}`);
  assert.deepEqual(
    (await ask('GET', `/networks/${network.id}`)).body.network.servers,
    [],
  );
  assert.deepEqual(
    (await ask('GET', `/firewalls/${firewall.id}`)).body.firewall.applied_to,
    [],
  );
});

test('more visitors than one server can serve leave copies waiting, and a second server takes them', async () => {
  const waiting = () =>
    placement(state, master).pods.filter((p) => !p.server).length;
  assert.equal(waiting(), 0);
  state.setLoad(true);
  assert.equal(waiting(), 2);
  await ask('POST', '/servers', { name: 'w-2', server_type: 'cx33' });
  assert.equal(waiting(), 2, 'a server that is starting takes nothing');
  clock += BOOT_MS + 1;
  assert.equal(waiting(), 0);
  const pods = (await kube('/api/v1/pods')).body.items;
  assert.equal(
    new Set(pods.map((p) => p.metadata.name)).size,
    pods.length,
    'two copies share a name',
  );
  state.setLoad(false);
});

test('the next server fails once, when it was asked to', async () => {
  state.data.failNext = true;
  await ask('POST', '/servers', { name: 'w-3', server_type: 'cx23' });
  clock += 10 * BOOT_MS;
  assert.ok(!state.joinedAt().includes('w-3'));
  await ask('POST', '/servers', { name: 'w-4', server_type: 'cx23' });
  clock += BOOT_MS + 1;
  assert.ok(state.joinedAt().includes('w-4'));
});

test('a read nobody declared is refused and kept, and so is every write to the cluster', async () => {
  state.unexpected.clear();
  assert.equal((await kube('/apis/example.com/v1/things')).status, 404);
  assert.equal((await kube('/api/v1/pods', 'POST')).status, 403);
  assert.equal((await ask('GET', '/load_balancers')).status, 404);
  assert.deepEqual(
    [...state.unexpected.keys()],
    [
      'cluster GET /apis/example.com/v1/things',
      'cluster POST /api/v1/pods',
      'provider GET /load_balancers',
    ],
  );
});

test('only the changes of the scenario pass', () => {
  assert.ok(allowed('GET', '/anything'));
  assert.ok(allowed('PATCH', '/infrastructure/scaling-groups/g/floor'));
  for (const [method, path] of [
    ['POST', '/applications'],
    ['DELETE', `/infrastructure/clusters/${CLUSTER}`],
    ['POST', '/auth/api-keys'],
    ['PUT', '/management/providers/hetzner/enable'],
    ['POST', '/infrastructure/scaling-groups/g/floor'],
    ['PATCH', '/infrastructure/scaling-groups/g/floor/more'],
  ])
    assert.ok(!allowed(method, path), `${method} ${path}`);
});

test('every tool result says it is simulated, streamed or not', () => {
  const result = {
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: 'one node' }] },
  };
  assert.match(
    JSON.parse(labelBody(JSON.stringify(result), 'application/json')).result
      .content[0].text,
    /^SIMULATED/,
  );
  const event = labelBody(
    `event: message\ndata: ${JSON.stringify(result)}\n\n`,
    'text/event-stream',
  );
  assert.match(
    JSON.parse(/^data: (.*)$/m.exec(event)[1]).result.content[0].text,
    /^SIMULATED/,
  );
});

test('the door answers only at home, and never invents for someone who is not signed in', async () => {
  const core = createServer((req, res) => res.writeHead(401).end('{}'));
  await new Promise((resolve) => core.listen(0, '127.0.0.1', resolve));
  open.push(core);
  const web = mkdtempSync(join(tmpdir(), 'flui-demo-'));
  writeFileSync(join(web, 'index.html'), '<title>home</title>');
  const door = front({
    web,
    core: { host: '127.0.0.1', port: core.address().port },
    dashboard: () => ({ simulation: true }),
    read: async () => ({ made: 'up' }),
    control: { ready: () => true, answer: async () => ({ ok: true }) },
    session: async () => ({ access_token: 't' }),
    authorised: async (headers) => headers.authorization === 'Bearer t',
  });
  await new Promise((resolve) => door.listen(0, '127.0.0.1', resolve));
  open.push(door);
  const url = `http://127.0.0.1:${door.address().port}`;
  const get = (path, headers = {}, method = 'GET') =>
    fetch(url + path, { headers, method });

  assert.equal((await get('/api/v1/x')).status, 401);
  const made = await get('/api/v1/x', { authorization: 'Bearer t' });
  assert.deepEqual(
    [made.status, made.headers.get('x-flui-simulated')],
    [200, '1'],
  );
  assert.equal(
    (await get('/demo/state', { origin: 'https://example.com' })).status,
    403,
  );
  assert.equal((await get('/demo/session', {}, 'POST')).status, 403);
  assert.equal(
    (await get('/demo/session', { 'x-flui-demo': '1' }, 'POST')).status,
    200,
  );
  for (const path of [
    '/../../package.json',
    '/..%2f..%2fpackage.json',
    '/agents',
  ]) {
    assert.equal(await (await get(path)).text(), '<title>home</title>');
  }
  rmSync(web, { recursive: true });
});

test('a scenario opens at an address this copy has', () => {
  const scenarios = catalogue.scenarios.filter((s) =>
    s.modes.includes('docker'),
  );
  assert.ok(scenarios.length >= 3);
  for (const { id, dockerPath } of scenarios) {
    assert.ok(dockerPath, `${id} opens nowhere in the Docker demo`);
    assert.doesNotMatch(dockerPath, /example-/);
  }
});
