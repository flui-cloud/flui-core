/**
 * Walks a running demo the way a person and their agent would, and fails on the
 * first thing Flui asked for that the simulation does not declare.
 *
 *   node demo/test/image.mjs [--engine docker|podman] [--container flui-demo] [--url http://localhost:4280] [--slow]
 *
 * --slow adds the server that never starts: Flui waits four minutes for it.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    engine: { type: 'string', default: 'docker' },
    container: { type: 'string', default: 'flui-demo' },
    url: { type: 'string', default: 'http://localhost:4280' },
    slow: { type: 'boolean', default: false },
  },
});
const URL_ = values.url;
const CLUSTER = '00000000-0000-4000-8000-000000000001';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inside = (...command) => execFileSync(values.engine, ['exec', values.container, ...command], { encoding: 'utf8' });
const sql = (text) => inside('psql', '-h', '127.0.0.1', '-U', 'flui', '-d', 'flui', '-qAt', '-c', text).trim();

const provider = (what) => JSON.parse(inside('wget', '-qO-', `http://127.0.0.1:9100/v1/${what}`));

const demo = async (path, method = 'POST') => {
  const answer = await fetch(`${URL_}/demo/${path}`, { method, headers: { 'x-flui-demo': '1' } });
  assert.equal(answer.status, 200, `/demo/${path} answered ${answer.status}`);
  return answer.json();
};

let token;
const api = async (method, path, body) => {
  const answer = await fetch(`${URL_}/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text ? JSON.parse(text) : null, headers: answer.headers };
};
const read = async (path) => {
  const { status, body } = await api('GET', path);
  assert.equal(status, 200, `GET ${path} answered ${status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
};

const key = JSON.parse(inside('flui-demo', 'connect', 'json')).mcpServers['flui-demo'].headers.Authorization;
const rpc = async (method, params) => {
  const answer = await fetch(`${URL_}/mcp`, { method: 'POST', headers: { authorization: key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await answer.text();
  return JSON.parse(text.replace(/^event:.*$/gm, '').replace(/^data: ?/gm, '').trim());
};
const tool = async (name, args = {}) => {
  const { result, error } = await rpc('tools/call', { name, arguments: args });
  assert.ok(result, `${name}: ${JSON.stringify(error)}`);
  const [label, ...rest] = result.content.map((c) => c.text);
  assert.match(label, /^SIMULATED/, `${name} answered without the label`);
  return rest.join('\n');
};

const until = async (what, seconds, check) => {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const found = await check();
    if (found) return found;
    assert.ok(Date.now() < end, `${what}: not within ${seconds} s`);
    await wait(500);
  }
};

const pending = async () => (await read('/agent/proposals')).filter((p) => p.status === 'PENDING');
const asked = async (name, args) => {
  const before = await tool(name, args);
  assert.match(before, /APPROVAL REQUIRED/, `${name} acted without asking: ${before.slice(0, 300)}`);
  const [proposal] = await pending();
  assert.ok(proposal, `${name} raised no request`);
  assert.ok(before.includes(`${URL_}/agents/requests/${proposal.id}`), `the link does not open this demo: ${before}`);
  return proposal;
};
const decide = (proposal, decision) => api('POST', `/agent/proposals/${proposal.id}/decide`, { decision });
const nodes = async () => (await read(`/infrastructure/clusters/${CLUSTER}`)).nodes;
const group = async () => {
  const found = await read(`/infrastructure/clusters/${CLUSTER}/scaling-groups`);
  return (found.items ?? found)[0];
};

const steps = [];
const step = (name, run) => steps.push([name, run]);

step('opens without an account, and only here', async () => {
  token = (await demo('session')).access_token;
  assert.ok(token);
  const bare = await fetch(`${URL_}/demo/session`, { method: 'POST' });
  assert.equal(bare.status, 403, 'a form of another site can open a session');
  const elsewhere = await fetch(`${URL_}/demo/state`, { headers: { origin: 'https://example.com' } });
  assert.equal(elsewhere.status, 403, 'another site can read the demo');
  const { hostname, port } = new URL(URL_);
  const renamed = await new Promise((resolve, reject) => request({ hostname, port, path: '/demo/state', headers: { host: 'attacker.example' } }, (r) => resolve(r.statusCode)).on('error', reject).end());
  assert.equal(renamed, 403, 'a renamed host can read the demo');
});

step('starts from the first day', async () => {
  const state = await demo('reset');
  assert.deepEqual([state.servers, state.load, state.waiting], [['production-1'], false, []]);
  token = (await demo('session')).access_token;
  assert.equal((await nodes()).length, 1);
});

step('adds a subnet to a real network record', async () => {
  const [net] = (await read('/vnets')).vnets;
  const made = await api('POST', `/vnets/${net.id}/subnets`, { ipRange: '10.10.2.0/24', networkZone: 'eu-central' });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const now = (await read('/vnets')).vnets.find((v) => v.id === net.id);
  assert.deepEqual(now.subnets.map((s) => s.ipRange).sort(), ['10.10.1.0/24', '10.10.2.0/24']);
});

/** What the dashboard asks for while its pages are opened one by one. */
const PAGES = JSON.parse(readFileSync(new URL('./pages.json', import.meta.url), 'utf8'));
const everyPage = async () => {
  const group_ = (await group()).id;
  const values = { cluster: CLUSTER, app: '00000000-0000-4000-8000-000000000101', group: group_, start: new Date(Date.now() - 3_600_000).toISOString(), end: new Date().toISOString() };
  const broken = [];
  for (const page of PAGES) {
    const { status } = await api('GET', page.replace(/\{(\w+)\}/g, (_, name) => values[name]));
    if (status >= 400) broken.push(`${status} ${page}`);
  }
  assert.deepEqual(broken, []);
};
step('answers everything its pages ask', everyPage);

step('refuses what it does not simulate, with the reason', async () => {
  const refused = await api('POST', '/applications', { name: 'x' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'NOT_SIMULATED');
  assert.match(await tool('cluster_create', { name: 'second', provider: 'hetzner', region: 'fsn1', nodeSize: 'cx23', workerCount: 0 }), /not part of the simulation/i);
});

step('more visitors leave copies waiting', async () => {
  const state = await demo('load/on');
  assert.deepEqual(state.waiting, ['API', 'API']);
  const { metrics } = await read(`/infrastructure/clusters/${CLUSTER}/autoscale/status`);
  assert.ok(metrics.memoryPct > 85, `the pressure does not show: ${JSON.stringify(metrics)}`);
  await until('the group to see them', 25, async () => (await read(`/infrastructure/clusters/${CLUSTER}/scaling`)).pendingPods === 2);
});

let id;
step('first consent: the minimum, refused once', async () => {
  id = (await group()).id;
  const proposal = await asked('scaling_group_floor', { groupId: id, min: 3 });
  assert.equal((await decide(proposal, 'deny')).status, 201);
  assert.doesNotMatch(await tool('scaling_group_floor', { groupId: id, min: 3 }), /"floorHeldNow": 3/);
  assert.equal((await group()).bounds.min, 1);
});

step('an agent cannot answer for the person', async () => {
  const proposal = await asked('scaling_group_floor', { groupId: id, min: 2 });
  const own = await fetch(`${URL_}/api/v1/agent/proposals/${proposal.id}/decide`, { method: 'POST', headers: { authorization: key, 'content-type': 'application/json' }, body: '{"decision":"once"}' });
  assert.ok(own.status === 403 || own.status === 401, `the agent approved its own request: ${own.status}`);
});

step('a request that expired is asked again', async () => {
  const [proposal] = await pending();
  sql(`update action_proposals set "expiresAt"=now()-interval '1 minute' where id='${proposal.id}'`);
  assert.ok((await decide(proposal, 'once')).status >= 400, 'an expired request was approved');
});

step('first consent: the minimum, allowed once', async () => {
  const proposal = await asked('scaling_group_floor', { groupId: id, min: 2 });
  assert.equal((await decide(proposal, 'once')).status, 201);
  await tool('scaling_group_floor', { groupId: id, min: 3 });
  assert.equal((await group()).bounds.min, 1, 'the consent was spent on other arguments');
  assert.match(await tool('scaling_group_floor', { groupId: id, min: 2 }), /"floorHeldNow": 2/);
});

step('second consent: the purchase, with its price', async () => {
  const { chosen } = await until('a machine to propose', 20, async () => {
    const preview = JSON.parse(await tool('scaling_preview', { groupId: id }));
    return preview.chosen && preview;
  });
  const args = { groupId: id, shape: chosen.shape, region: chosen.region };
  const proposal = await asked('scaling_approve_purchase', args);
  assert.match(proposal.sentence, new RegExp(`a ${chosen.shape} in ${chosen.region}`));
  const price = await read(proposal.estimateRef);
  assert.equal(price.server, chosen.shape);
  assert.match(price.price, /^€\d+\.\d\d a month/);
  assert.equal((await nodes()).length, 1, 'a server was added before the consent');
  assert.equal((await decide(proposal, 'once')).status, 201);
  assert.match(await tool('scaling_approve_purchase', args), /"outcome": "added"/);
  await until('the new server', 60, async () => {
    const all = await nodes();
    return all.length === 2 && all.every((n) => n.status === 'ready') && all;
  });
  const state = await demo('state', 'GET');
  assert.deepEqual(state.waiting, [], 'the waiting copies did not find room');
  assert.equal(state.servers.length, 2);
  const [net] = provider('networks').networks;
  assert.equal(net.servers.length, 2, 'the new server is outside the network');
});

step('the consent was spent', async () => {
  const again = await tool('scaling_approve_purchase', { groupId: id, shape: 'cx33', region: 'fsn1' });
  assert.doesNotMatch(again, /"outcome": "added"/);
  assert.equal((await nodes()).length, 2);
  for (const p of await pending()) await decide(p, 'deny');
});

step('the firewall covers the new server', async () => {
  const { servers } = provider('servers');
  assert.equal(servers.length, 2);
  for (const { applied_to } of provider('firewalls').firewalls) {
    const selector = applied_to.find((a) => a.label_selector)?.label_selector.selector ?? '';
    const [label, value] = selector.split('=');
    const direct = applied_to.map((a) => a.server?.id);
    for (const s of servers) assert.ok(direct.includes(s.id) || (label && s.labels[label] === value), `${s.name} is outside the firewall`);
  }
});

step('every page agrees on the new server', async () => {
  await everyPage();
  const { servers } = await read(`/observability/clusters/${CLUSTER}/metrics`);
  assert.equal(servers.length, 2);
  await until('the map to show the new server', 30, async () => {
    const map = await read('/topology?system=1');
    return JSON.stringify(map).includes('production-worker-1');
  });
  assert.ok(!JSON.stringify(await read('/topology?system=1')).includes('public-address'));
  await until('the group to see that nothing waits', 25, async () => (await read(`/infrastructure/clusters/${CLUSTER}/scaling`)).pendingPods === 0);
  const apps = await read(`/clusters/${CLUSTER}/applications/grouped?refresh=true`);
  assert.ok(!/"status":"(degraded|failed)"/.test(JSON.stringify(apps)), 'an application is still in trouble');
});

if (values.slow)
  step('a server that does not start is said, and buys nothing more on its own', async () => {
    await demo('reset');
    token = (await demo('session')).access_token;
    id = (await group()).id;
    await demo('load/on');
    await demo('next-server/fails');
    await decide(await asked('scaling_group_floor', { groupId: id, min: 2 }), 'once');
    await tool('scaling_group_floor', { groupId: id, min: 2 });
    const args = { groupId: id, shape: 'cx33', region: 'fsn1' };
    await decide(await asked('scaling_approve_purchase', args), 'once');
    await tool('scaling_approve_purchase', args);
    const failed_ = () => sql(`select count(*) from infrastructure_operations where "operationType"='add_worker' and status='FAILED'`) === '1';
    await until('the failure', 420, failed_);
    assert.equal((await nodes()).filter((n) => n.status === 'ready').length, 1);
    assert.deepEqual((await nodes()).map((n) => n.status).sort(), ['error', 'ready'], 'the server that did not start is not shown as such');
    assert.equal(provider('servers').servers.length, 2, 'another server was bought after the failure');
    const retry = await asked('scaling_group_retry_purchase', { groupId: id });
    assert.equal((await decide(retry, 'once')).status, 201);
    await tool('scaling_group_retry_purchase', { groupId: id });
    await decide(await asked('scaling_approve_purchase', args), 'once');
    await tool('scaling_approve_purchase', args);
    await until('the second server', 60, async () => (await nodes()).filter((n) => n.status === 'ready').length === 2);
  });

step('goes back to the first day', async () => {
  const state = await demo('reset');
  assert.deepEqual([state.servers, state.load, state.waiting], [['production-1'], false, []]);
  token = (await demo('session')).access_token;
  assert.equal((await nodes()).length, 1);
  assert.equal((await pending()).length, 0);
});

step('asked for nothing the simulation does not declare', async () => {
  const { notSimulated, refusedOutside } = await demo('state', 'GET');
  assert.deepEqual({ notSimulated, refusedOutside }, { notSimulated: [], refusedOutside: [] });
});

let failed = 0;
const began = Date.now();
for (const [name, run] of steps) {
  const at = Date.now();
  try {
    await run();
    console.log(`ok   ${((Date.now() - at) / 1000).toFixed(1)}s  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${((Date.now() - at) / 1000).toFixed(1)}s  ${name}\n       ${error.message}`);
  }
}
console.log(`${steps.length - failed}/${steps.length} in ${((Date.now() - began) / 1000).toFixed(1)} s`);
process.exit(failed ? 1 : 0);
