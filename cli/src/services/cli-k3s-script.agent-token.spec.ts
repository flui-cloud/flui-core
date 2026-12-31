jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

import { redactBootstrapSecrets } from '../lib/redact-bootstrap-secrets';
import { CliK3sScriptService, K3sMasterConfig } from './cli-k3s-script.service';

const DROP_IN = '/etc/rancher/k3s/config.yaml.d/20-flui-agent-token.yaml';
const master: K3sMasterConfig = {
  clusterId: 'c1',
  clusterName: 'control-cluster',
  k3sToken: 'server-token',
  instanceId: 'control-cluster-master',
  instanceName: 'control-cluster-master',
  provider: 'hetzner',
  postgresPassword: 'p',
  redisPassword: 'r',
  grafanaPassword: 'g',
};

describe('the token workers join with, on a cluster the CLI creates', () => {
  const service = new CliK3sScriptService({ writeLog: jest.fn() } as never);

  it('is known to the server before any downloaded script runs, and handed to the platform', async () => {
    const script = await service.generateMasterScript({
      ...master,
      k3sAgentToken: 'agent-token-value',
    });

    expect(script).toContain("export K3S_TOKEN='server-token'");
    expect(script).toContain("export K3S_AGENT_TOKEN='agent-token-value'");
    expect(script.indexOf(DROP_IN)).toBeGreaterThan(-1);
    expect(script.indexOf(DROP_IN)).toBeLessThan(script.indexOf('curl -fsSL'));
    expect(redactBootstrapSecrets(script)).not.toContain('agent-token-value');
  });

  it('is not set up for a cluster that has none, nor on a worker, and one left behind is removed', async () => {
    const worker = {
      ...master,
      masterIp: '10.0.0.2',
      k3sToken: 'agent-token-value',
    };
    for (const script of [
      await service.generateMasterScript(master),
      await service.generateWorkerScript(worker),
    ]) {
      expect(script).not.toMatch(/K3S_AGENT_TOKEN/);
      expect(script).toContain(`rm -f ${DROP_IN}`);
      expect(script.indexOf(DROP_IN)).toBeLessThan(
        script.indexOf('curl -fsSL'),
      );
    }
  });
});

describe('the DNS webhook of Flui, on a cluster the CLI creates', () => {
  const service = new CliK3sScriptService({ writeLog: jest.fn() } as never);
  const before = process.env.FLUI_DNS_WEBHOOK_CLUSTER;

  afterEach(() => {
    if (before === undefined) delete process.env.FLUI_DNS_WEBHOOK_CLUSTER;
    else process.env.FLUI_DNS_WEBHOOK_CLUSTER = before;
  });

  it('is asked for only when the cluster is the chosen one', async () => {
    delete process.env.FLUI_DNS_WEBHOOK_CLUSTER;
    const plain = await service.generateMasterScript(master);
    expect(plain).not.toContain('FLUI_DNS_WEBHOOK');

    process.env.FLUI_DNS_WEBHOOK_CLUSTER = 'control-cluster';
    expect(await service.generateMasterScript(master)).toContain(
      "export INSTALL_FLUI_DNS_WEBHOOK='true'",
    );
  });
});
