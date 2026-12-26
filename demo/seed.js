'use strict';
// Runs once, while the image is built: Flui creates its own tables and the
// simulated cluster goes in through its API wherever there is one.
const { execFileSync } = require('node:child_process');
const {
  createCipheriv,
  generateKeyPairSync,
  randomBytes,
} = require('node:crypto');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { State } = require('./lib/state');
const { providerHandler } = require('./lib/provider');
const { clusterHandler } = require('./lib/cluster');
const { APPS, CLUSTER, MASTER, NAMESPACE, PROJECT } = require('./lib/world');
const rt = require('./lib/runtime');

const TYPE = 'cx33';

function seal(text) {
  const iv = randomBytes(16);
  const cipher = createCipheriv(
    'aes-256-gcm',
    Buffer.from(rt.SEED_KEY, 'hex'),
    iv,
  );
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

const quote = (value) =>
  value === null || value === undefined
    ? 'null'
    : typeof value === 'object'
      ? `'${JSON.stringify(value).replaceAll("'", "''")}'`
      : typeof value === 'string'
        ? `'${value.replaceAll("'", "''")}'`
        : String(value);
const insert = (table, row) =>
  `insert into ${table}(${Object.keys(row)
    .map((k) => `"${k}"`)
    .join(',')}) values(${Object.values(row).map(quote).join(',')});`;

/** A public key for the installation's servers. Its other half is dropped here: no server exists to open. */
function sshPublicKey() {
  const raw = generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .subarray(-32);
  const part = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(raw)]).toString('base64')} flui-demo`;
}

async function main() {
  mkdirSync(rt.DATA, { recursive: true });
  execFileSync(
    'initdb',
    [
      '-D',
      rt.PG,
      '-U',
      'flui',
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C',
    ],
    { stdio: 'ignore' },
  );
  const pg = await rt.startPostgres();
  const redis = rt.startRedis();
  rt.sql('create database flui', 'postgres');

  const state = new State(join(rt.DATA, 'seed-state.json'));
  const master = {
    name: 'production-1',
    privateIp: '10.10.1.11',
    type: TYPE,
    since: Date.now() - 24 * 86_400_000,
  };
  const provider = await rt.listen(providerHandler(state), rt.PORTS.provider);
  const cluster = await rt.listen(
    clusterHandler(state, master),
    rt.PORTS.cluster,
  );

  const password = randomBytes(18).toString('base64url');
  const env = rt.coreEnv({
    jwt: randomBytes(48).toString('hex'),
    password,
    publicUrl: 'http://localhost:4280',
  });
  env.MCP_SELF_API_URL = `http://127.0.0.1:${rt.PORTS.core}/api/v1`;
  const core = await rt.startCore(env);

  const base = `http://127.0.0.1:${rt.PORTS.core}/api/v1`;
  let token = '';
  const call = async (method, path, body) => {
    const answer = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await answer.text();
    if (!answer.ok)
      throw new Error(
        `${method} ${path}: ${answer.status} ${text.slice(0, 300)}`,
      );
    return text ? JSON.parse(text) : null;
  };
  token = (await call('POST', '/auth/login', { email: rt.EMAIL, password }))
    .access_token;

  await call('POST', '/management/providers/hetzner/configure', {
    provider: 'hetzner',
    credentials: {
      provider: 'hetzner',
      type: 'api_key',
      apiKey: 'x'.repeat(64),
    },
    enabledRegions: ['fsn1'],
  });
  await call('PUT', '/management/providers/hetzner/enable', { enabled: true });
  await call('POST', '/access/ca/register', { publicKey: sshPublicKey() });
  const net = await call('POST', '/vnets', {
    name: 'production-net',
    provider: 'hetzner',
    ipRange: '10.10.0.0/16',
    metadata: { clusterId: CLUSTER },
    subnets: [{ ipRange: '10.10.1.0/24', networkZone: 'eu-central' }],
  });

  const bought = await fetch(
    `http://127.0.0.1:${rt.PORTS.provider}/v1/servers`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: master.name,
        server_type: TYPE,
        image: 'ubuntu-24.04',
        networks: [state.data.networks[0].id],
        labels: { 'flui-cluster-id': CLUSTER },
      }),
    },
  ).then((r) => r.json());
  delete state.data.boots[master.name];
  const kubeconfig = `apiVersion: v1
kind: Config
clusters: [{name: demo, cluster: {server: "http://127.0.0.1:${rt.PORTS.cluster}", insecure-skip-tls-verify: true}}]
users: [{name: demo, user: {token: simulated}}]
contexts: [{name: demo, context: {cluster: demo, user: demo}}]
current-context: demo
`;
  const ip = bought.server.public_net.ipv4.ip;
  const created = new Date(master.since).toISOString();
  const placed = { ipAddress: ip, privateIp: master.privateIp };
  rt.sql(
    [
      insert('infrastructure_clusters', {
        id: CLUSTER,
        name: 'production',
        provider: 'hetzner',
        region: 'fsn1',
        nodeSize: TYPE,
        nodeCount: 1,
        k3sTokenEncrypted: seal('simulated'),
        kubeconfigEncrypted: seal(kubeconfig),
        status: 'ready',
        clusterType: 'workload',
        masterIpAddress: ip,
        masterPrivateIp: master.privateIp,
        masterNodeId: MASTER,
        metadata: {
          vnetConfig: { vnetId: net.id, subnetId: net.subnets[0].id },
        },
        k3sVersion: 'v1.35.1+k3s1',
        createdAt: created,
      }),
      insert('infrastructure_cluster_nodes', {
        id: MASTER,
        clusterId: CLUSTER,
        serverName: master.name,
        providerResourceId: String(bought.server.id),
        nodeType: 'master',
        ...placed,
        status: 'ready',
        provider: 'hetzner',
        region: 'fsn1',
        serverType: TYPE,
        createdAt: created,
      }),
      insert('projects', {
        id: PROJECT,
        name: 'Shop',
        slug: 'shop',
        color: 'blue',
      }),
      ...APPS.map((a) =>
        insert('applications', {
          id: a.id,
          name: a.name,
          slug: a.slug,
          category: 'user',
          sourceType: 'docker_image',
          clusterId: CLUSTER,
          k8sNamespace: NAMESPACE,
          status: 'running',
          reconciliationStatus: 'IN_SYNC',
          imageRef: `demo/${a.slug}:1.0.0`,
          replicas: a.copies,
          port: a.port,
          workloadKind: a.workload,
          exposure: a.exposure,
          projectId: a.project ? PROJECT : null,
          resources: {
            requests: { cpu: `${a.cpuM}m`, memory: `${a.memMb}Mi` },
            limits: { memory: `${a.limitMb}Mi` },
          },
          isFluiManaged: true,
          createdAt: created,
          lastDeployedAt: created,
        }),
      ),
    ].join('\n'),
  );

  await call('POST', `/firewalls/cluster/${CLUSTER}/enable`);
  await call('POST', `/infrastructure/clusters/${CLUSTER}/scaling-groups`, {
    name: 'shop',
    bounds: { min: 1, desired: 1, max: 3 },
    regions: ['fsn1'],
    shapes: ['cx23', 'cx33'],
    limits: { maxMonthlyCost: 30 },
    provision: 'manual',
  });
  await rt.wait(1500);

  await rt.stop(core);
  state.save();
  writeFileSync(join(rt.DATA, 'master.json'), JSON.stringify(master));
  rt.sql(`truncate mcp_tool_call_logs; delete from api_keys;`);
  rt.sql('alter database flui rename to flui_seed', 'postgres');
  rt.sql('create database flui template flui_seed', 'postgres');
  if (state.unexpected.size)
    console.log('not simulated:', [...state.unexpected.keys()]);
  provider.close();
  cluster.close();
  await rt.stop(redis);
  await rt.stop(pg, 'SIGINT');
  rmSync(join(rt.DATA, 'core.log'), { force: true });
  rmSync(join(rt.DATA, 'egress.log'), { force: true });
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error.stderr?.toString() || error);
    process.exit(1);
  },
);
